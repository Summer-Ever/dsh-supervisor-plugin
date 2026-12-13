// 单元测试：日志帧重写、队列写入、协议追加。不接触真实会话日志。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { planRewrite, decodeFrames, encodeFrames, pidAlive } from '../lib/session-purge.mjs'
import { appendReportProtocol, REPORT_PROTOCOL_MARKER } from '../src/report-protocol.mjs'
import { enqueuePurge, queueFileFor } from '../src/purge.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-unit-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('planRewrite 只删命中 catalog，非 catalog 行逐字节保留', () => {
  const lines = [
    JSON.stringify({ type: 'event', seq: 1, data: { text: '普通事件' } }),
    JSON.stringify({ type: 'subagent/catalog', seq: 2, data: { childId: 'a', name: 'A' } }),
    JSON.stringify({ type: 'subagent/catalog', seq: 3, data: { childId: 'b', name: 'B' } }),
    JSON.stringify({ type: 'subagent/catalog', seq: 4, data: { childId: 'c', name: 'C' } }),
    JSON.stringify({ type: 'event', seq: 5, data: { text: '尾部' } }),
  ]
  const plan = planRewrite(lines, ['a', 'b', 'c'], ['b'])
  assert.deepEqual(plan.removed.map(row => row.id), ['a', 'c'])
  assert.deepEqual(plan.kept, [lines[0], lines[2], lines[4]])
  assert.equal(plan.catalogIn, 3)
  assert.equal(plan.kept.length, 3)
})

test('decodeFrames/encodeFrames 往返，坏帧被计数且不污染文本', () => {
  const lines = ['{"seq":1}', '{"seq":2}', '{"seq":3}']
  const encoded = encodeFrames(lines, 1)
  assert.equal(decodeFrames(encoded).text, `${lines.join('\n')}\n`)
  assert.equal(decodeFrames(encoded).bad, 0)
  assert.equal(decodeFrames(encoded).frames, 3)
  const corrupted = Buffer.concat([encoded.subarray(0, 20), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0]), encoded.subarray(20)])
  assert.ok(decodeFrames(corrupted).bad >= 1)
})

test('appendReportProtocol 追加一次且幂等', () => {
  const once = appendReportProtocol('原始任务正文')
  assert.ok(once.startsWith('原始任务正文'))
  assert.equal(once.split(REPORT_PROTOCOL_MARKER).length - 1, 1)
  assert.match(once, /结论先行/)
  assert.match(once, /150–250 汉字/)
  assert.equal(appendReportProtocol(once), once)
})

test('enqueuePurge 写队列并以 detached/stdio:ignore 启动 helper', () => {
  const home = path.join(tmp, 'home-a')
  fs.mkdirSync(home, { recursive: true })
  const log = path.join(home, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, encodeFrames(['{"seq":1}']))
  const calls = []
  const fakeSpawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 4242, unref() {} } }
  const result = enqueuePurge({ ids: ['a', 'b'], keep: ['b'], dshHome: home, logPath: log, dshPid: 999999, spawnImpl: fakeSpawn, nodeBinary: 'C:\\fake\\node.exe' })
  assert.equal(result.queued, 1)
  assert.deepEqual(result.ids, ['a'])
  assert.equal(result.helper_pid, 4242)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.detached, true)
  assert.equal(calls[0].opts.stdio, 'ignore')
  assert.deepEqual(calls[0].args.slice(1), [queueFileFor(home)])
  const queue = JSON.parse(fs.readFileSync(queueFileFor(home), 'utf8'))
  assert.deepEqual(queue.ids, ['a'])
  assert.equal(queue.helper_pid, 4242)
  assert.equal(queue.dsh_pid, 999999)
})

test('enqueuePurge 在旧 helper 仍存活时合并 ids 并复用，不重复 spawn', async () => {
  const home = path.join(tmp, 'home-b')
  fs.mkdirSync(home, { recursive: true })
  const log = path.join(home, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, encodeFrames(['{"seq":1}']))
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' })
  sleeper.unref()
  try {
    fs.writeFileSync(queueFileFor(home), JSON.stringify({
      version: 1, created_at: '2026-01-01T00:00:00.000Z', dsh_home: home, log,
      ids: ['a'], keep: [], dsh_pid: 1, apply_now: false,
      result_path: path.join(home, 'supervisor-purge-last-result.json'), helper_pid: sleeper.pid,
    }))
    const result = enqueuePurge({ ids: ['b'], dshHome: home, logPath: log, dshPid: 1, spawnImpl: () => { throw Error('不应 spawn') }, nodeBinary: process.execPath })
    assert.equal(result.reused_helper, true)
    assert.equal(result.helper_pid, sleeper.pid)
    assert.deepEqual(result.ids.sort(), ['a', 'b'])
    const queue = JSON.parse(fs.readFileSync(queueFileFor(home), 'utf8'))
    assert.deepEqual(queue.ids.sort(), ['a', 'b'])
    assert.equal(queue.created_at, '2026-01-01T00:00:00.000Z')
  } finally {
    try { process.kill(sleeper.pid) } catch { /* ignore */ }
  }
})

test('pidAlive 区分存活/不存在，且不主动杀进程', () => {
  assert.equal(pidAlive(process.pid), true)
  assert.equal(pidAlive(999999), false)
  assert.equal(pidAlive(Number(process.ppid)), true)
})

test('helper 在 dsh_pid 存活时超时退出，日志一字节不写（假 pid/短等待，不误杀）', () => {
  const home = path.join(tmp, 'home-c')
  fs.mkdirSync(home, { recursive: true })
  const log = path.join(home, 'session.v4.jsonl.zstd')
  const raw = encodeFrames([
    JSON.stringify({ type: 'subagent/catalog', seq: 1, data: { childId: 'a' } }),
    JSON.stringify({ type: 'event', seq: 2, data: { text: '保留' } }),
  ], 1)
  fs.writeFileSync(log, raw)
  const queuePath = queueFileFor(home)
  const resultPath = path.join(home, 'supervisor-purge-last-result.json')
  fs.writeFileSync(queuePath, JSON.stringify({
    version: 1, created_at: new Date().toISOString(), dsh_home: home, log, ids: ['a'], keep: [],
    dsh_pid: process.pid, apply_now: false, result_path: resultPath, max_wait_ms: 700, poll_ms: 100,
  }))
  const helper = fileURLToPath(new URL('../lib/session-purge.mjs', import.meta.url))
  const out = spawnSync(process.execPath, [helper, queuePath], {
    env: { ...process.env, DSH_HOME: home }, encoding: 'utf8', timeout: 20000,
  })
  assert.equal(out.status, 3, out.stderr)
  assert.deepEqual(fs.readFileSync(log), raw, 'DSH 存活期间日志必须逐字节不变')
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
  assert.equal(pidAlive(process.pid), true, 'helper 不得杀死等待中的 DSH 进程')
})

test('index.js 的 dispatch 组装 task 时追加协议，且注册 supervisor_purge', () => {
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(source, /buildChildPrompt\(appendReportProtocol\(task\)\)/)
  assert.match(source, /purge: \['把要清理的子代理会话/)
})
