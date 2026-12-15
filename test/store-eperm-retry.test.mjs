// 回归：写入层 EPERM/EBUSY/EACCES 退避重试、会话配置「锁内重读 → 重跑 build → CAS 写」、
// 以及两个独立进程并发 saveSessionConfig 不丢更新。
// 只用临时 SUPERVISOR_HOME，绝不触碰真实 ~/.dsh。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, renameSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-store-eperm-'))
process.env.SUPERVISOR_HOME = HOME
const db = await import('../src/store.mjs')
const HOOKS = db.__writeTestHooks
const REAL = { rename: HOOKS.rename, sleep: HOOKS.sleep }

function restoreHooks() {
  HOOKS.rename = REAL.rename
  HOOKS.sleep = REAL.sleep
}

function eperm(code) {
  const error = new Error(`simulated ${code}`)
  error.code = code
  return error
}

function tmpLeftovers(dir) {
  return readdirSync(dir).filter(f => f.endsWith('.tmp'))
}

test.after?.(() => rmSync(HOME, { recursive: true, force: true }))

test('rename 遇 EPERM/EBUSY：退避重试后成功，且同一份数据只 rename 一次', () => {
  const file = path.join(HOME, 'retry-ok.json')
  const attempts = []
  const sleeps = []
  let okRenames = 0
  HOOKS.rename = (from, to) => {
    attempts.push(path.basename(from))
    if (attempts.length <= 2) throw eperm(attempts.length === 1 ? 'EPERM' : 'EBUSY')
    okRenames += 1
    renameSync(from, to)
  }
  HOOKS.sleep = ms => sleeps.push(ms)
  try {
    db.writeJson(file, { hello: 'world', n: 1 })
  } finally {
    restoreHooks()
  }
  assert.equal(attempts.length, 3, '应当重试两次后成功')
  assert.equal(okRenames, 1, '成功 rename 只发生一次（无双写）')
  assert.equal(sleeps.length, 2)
  assert.ok(sleeps[0] >= 20 && sleeps[0] <= 24, `第一次退避 ${sleeps[0]}ms`)
  assert.ok(sleeps[1] >= 60 && sleeps[1] <= 72, `第二次退避 ${sleeps[1]}ms`)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { hello: 'world', n: 1 })
  assert.deepEqual(tmpLeftovers(HOME), [], '不留临时文件')
  // 重试基于同一份 tmp：三次尝试的源文件名完全相同
  assert.equal(new Set(attempts).size, 1, '重试复用同一个已写好的临时文件')
})

test('重试耗尽：抛出原错误（不吞错），目标文件与临时文件都不留', () => {
  const file = path.join(HOME, 'retry-exhaust.json')
  const first = eperm('EPERM')
  let attempts = 0
  const sleeps = []
  HOOKS.rename = () => {
    attempts += 1
    throw first
  }
  HOOKS.sleep = ms => sleeps.push(ms)
  let caught = null
  try {
    db.writeJson(file, { never: true })
  } catch (error) {
    caught = error
  } finally {
    restoreHooks()
  }
  assert.equal(caught, first, '必须抛出原始错误对象')
  assert.equal(caught.code, 'EPERM')
  assert.equal(attempts, 1 + db.RENAME_RETRY_DELAYS_MS.length)
  assert.equal(sleeps.length, db.RENAME_RETRY_DELAYS_MS.length)
  assert.equal(existsSync(file), false, '目标文件未被写入')
  assert.deepEqual(tmpLeftovers(HOME), [], '临时文件已清理')
})

test('非可重试错误码：一次都不重试，直接抛出', () => {
  const file = path.join(HOME, 'retry-other.json')
  const boom = eperm('ENOSPC')
  let attempts = 0
  let sleeps = 0
  HOOKS.rename = () => {
    attempts += 1
    throw boom
  }
  HOOKS.sleep = () => {
    sleeps += 1
  }
  let caught = null
  try {
    db.writeJson(file, { never: true })
  } catch (error) {
    caught = error
  } finally {
    restoreHooks()
  }
  assert.equal(caught, boom)
  assert.equal(attempts, 1, 'ENOSPC 不重试')
  assert.equal(sleeps, 0)
  assert.deepEqual(tmpLeftovers(HOME), [])
})

test('saveSessionConfig：写入发生在会话文件锁内，且基于锁内重读到的最新内容', async () => {
  const id = 'lock-reread'
  await db.writeSessionConfigWith(id, () => ({ sessionId: id, checks: [], checkLog: [] }))
  const file = db.sessionFile(id)
  const cfg = db.loadSessionConfig(id)
  cfg.checks = [...(cfg.checks || []), { id: 'mine', createdAt: Date.now(), title: 'mine' }]

  // 模拟“别人在我读完之后、写入之前”写了新检查单并推进 rev。
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  raw.checks = [...(raw.checks || []), { id: 'other', createdAt: Date.now(), title: 'other' }]
  raw.rev = (Number(raw.rev) || 0) + 1
  writeFileSync(file, JSON.stringify(raw, null, 2))
  const revBefore = Number(raw.rev)

  let lockSeen = false
  HOOKS.rename = (from, to) => {
    lockSeen = existsSync(`${file}.lock`)
    renameSync(from, to)
  }
  try {
    await db.saveSessionConfig(cfg)
  } finally {
    restoreHooks()
  }

  assert.equal(lockSeen, true, '写入发生在 withFileLock(sessionFile) 之内')
  const after = db.loadSessionConfig(id)
  const ids = (after.checks || []).map(c => c.id).sort()
  assert.deepEqual(ids, ['mine', 'other'], '别人的新检查单没有被旧快照覆盖')
  assert.ok(Number(after.rev) > revBefore, 'rev 单调递增')
})

test('会话配置损坏仍然 fail-closed（assertNotCorrupt 未被回退）', async () => {
  const id = 'corrupt-guard'
  const file = db.sessionFile(id)
  db.writeJson(file, { sessionId: id, checks: [] })
  writeFileSync(file, '{ not json')
  await assert.rejects(
    async () => db.saveSessionConfig({ sessionId: id, checks: [], checkLog: [] }),
    error => error?.name === 'StoreCorruptError' && error?.code === 'ESUPERVISORCORRUPT',
  )
  assert.equal(readFileSync(file, 'utf8'), '{ not json', '损坏文件未被默认值覆盖')
})

test('两个独立进程并发 saveSessionConfig：不丢更新、不抛错', async () => {
  const id = 'two-procs'
  await db.writeSessionConfigWith(id, () => ({ sessionId: id, checks: [], checkLog: [] }))
  const rounds = 25
  const storeUrl = pathToFileURL(path.resolve('src/store.mjs')).href
  const childCode = `
process.env.SUPERVISOR_HOME = ${JSON.stringify(HOME)}
const db = await import(${JSON.stringify(storeUrl)})
const id = process.env.SID, tag = process.env.TAG, rounds = Number(process.env.ROUNDS)
let errors = 0, writes = 0
for (let i = 0; i < rounds; i += 1) {
  try {
    const cfg = db.loadSessionConfig(id)
    cfg.checks = [...(cfg.checks || []), { id: tag + '-' + i, createdAt: Date.now(), title: tag + '-' + i }]
    await db.saveSessionConfig(cfg)
    writes += 1
  } catch (error) {
    errors += 1
    console.error('CHILD_ERR ' + tag + ' ' + (error && error.code) + ' ' + (error && error.message))
  }
}
console.log(JSON.stringify({ tag, errors, writes }))
`
  const runChild = tag =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
        env: { ...process.env, SUPERVISOR_HOME: HOME, SID: id, TAG: tag, ROUNDS: String(rounds) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', d => (out += d))
      child.stderr.on('data', d => (err += d))
      child.on('error', reject)
      child.on('close', code => resolve({ code, out, err }))
    })

  const [a, b] = await Promise.all([runChild('A'), runChild('B')])
  const parse = r => JSON.parse(r.out.trim().split('\n').pop())
  const ra = parse(a)
  const rb = parse(b)
  assert.equal(a.code, 0, `A 退出码 ${a.code}: ${a.err}`)
  assert.equal(b.code, 0, `B 退出码 ${b.code}: ${b.err}`)
  assert.equal(ra.errors, 0, `A 报错 ${ra.errors} 次: ${a.err}`)
  assert.equal(rb.errors, 0, `B 报错 ${rb.errors} 次: ${b.err}`)
  assert.equal(ra.writes + rb.writes, rounds * 2)

  const final = JSON.parse(readFileSync(db.sessionFile(id), 'utf8'))
  const ids = new Set((final.checks || []).map(c => c.id))
  const missing = []
  for (const tag of ['A', 'B']) for (let i = 0; i < rounds; i += 1) if (!ids.has(`${tag}-${i}`)) missing.push(`${tag}-${i}`)
  assert.deepEqual(missing, [], `丢失检查单 ${missing.length} 条`)
  assert.equal(ids.size, rounds * 2)
  console.log(`TWO_PROC checks=${ids.size} lost=${missing.length} errA=${ra.errors} errB=${rb.errors}`)
})
