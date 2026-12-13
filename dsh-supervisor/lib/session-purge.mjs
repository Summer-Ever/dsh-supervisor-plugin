#!/usr/bin/env node
/**
 * session-purge — supervisor_purge 的后台执行端（detached helper）。
 *
 * 背景：DSH 运行期间会持续追加会话日志（session.v4.jsonl.zstd），且没有删除子智能体的 API。
 * 本 helper 由插件以 detached 方式启动，排队后轮询等待「DSH 宿主进程退出」，确认日志不再被
 * 占用后才重写：只删 `type === "subagent/catalog"` 且 childId 命中 ids 的事件，其它事件原样保留；
 * 随后把命中的 sessions/<ws>/<id> 与 storages/session_projcache/sessions/<id>.json 移入备份。
 *
 * 用法：node lib/session-purge.mjs <queue.json>
 *
 * 队列文件字段（由 src/purge.mjs 写入）：
 *   { version, created_at, dsh_home, log, ids, keep, dsh_pid, apply_now, result_path }
 *
 * 退出码：0 成功 / 2 参数或队列错误 / 3 等待超时（未写日志）/ 4 执行失败（已回滚或未写）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const DEFAULTS = {
  pollMs: 2000,
  maxWaitMs: 12 * 60 * 60 * 1000,
  flushMs: 2000,
  fallbackMs: 3000,
  fallbackNeed: 3,
  confirmGapMs: 250,
}

const iso = () => new Date().toISOString()

function note(home, entry) {
  try {
    const dir = path.join(home, 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'supervisor-purge.jsonl'),
      `${JSON.stringify({ at: iso(), helper_pid: process.pid, ...entry })}\n`)
  } catch { /* 日志失败不影响主流程 */ }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/** 某 pid 是否仍存在。tasklist 为主（Windows，CREATE_NO_WINDOW=windowsHide），kill(0) 兜底。 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    return out.split(/\r?\n/).some(line => line.includes(`"${pid}"`))
  } catch {
    try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
  }
}

/** 以 r+ 尝试打开：失败即视为仍被独占/占用（Windows 语义，见 docs/PURGE-QUEUE.md）。 */
export function tryOpenExclusive(file) {
  let fd = null
  try {
    fd = fs.openSync(file, 'r+')
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
}

/** 逐帧解码：每个 zstd magic 起始处解码一帧（Node 的 zstdDecompressSync 只消费第一帧并忽略尾随字节）。 */
export function decodeFrames(buf) {
  const positions = []
  let i = buf.indexOf(MAGIC)
  while (i !== -1) { positions.push(i); i = buf.indexOf(MAGIC, i + 4) }
  const parts = []
  let bad = 0
  for (const pos of positions) {
    try {
      const chunk = zlib.zstdDecompressSync(buf.subarray(pos))
      if (chunk.length) parts.push(chunk)
    } catch { bad++ }
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames: positions.length, bad }
}

/**
 * 把 JSONL 行重新压缩为 zstd 帧。
 * 原日志本来就是多行一帧（约 2 行/帧），这里固定 32 行/帧以减少帧数、加快重写与校验；
 * 解压后仍是连续的换行分隔 JSON，读取端不受影响。
 */
export function encodeFrames(lines, perFrame = 32) {
  const chunks = []
  for (let i = 0; i < lines.length; i += perFrame) {
    chunks.push(zlib.zstdCompressSync(Buffer.from(`${lines.slice(i, i + perFrame).join('\n')}\n`, 'utf8')))
  }
  return Buffer.concat(chunks)
}

function splitLines(text) {
  return text.split('\n').filter(line => line.trim())
}

function catalogIdOf(event) {
  return String(event?.data?.childId || '')
}

/**
 * 计算重写后的行：只移除 catalog 事件（childId 命中且不在 keep）。
 * 其它行原样保留（逐字节不变）。
 */
export function planRewrite(lines, ids, keep) {
  const keepSet = new Set(keep.map(String))
  const purgeSet = new Set(ids.map(String).filter(id => !keepSet.has(id)))
  const kept = []
  const removed = []
  let catalogIn = 0
  for (const line of lines) {
    let event = null
    try { event = JSON.parse(line) } catch { kept.push(line); continue }
    if (event?.type === 'subagent/catalog') {
      catalogIn++
      const id = catalogIdOf(event)
      if (purgeSet.has(id)) { removed.push({ id, name: event?.data?.name ?? null, seq: event?.seq ?? null }); continue }
    }
    kept.push(line)
  }
  const hash = crypto.createHash('sha256').update(kept.join('\n')).digest('hex')
  return { kept, removed, catalogIn, keptHash: hash }
}

function ensureDir(file) { fs.mkdirSync(path.dirname(file), { recursive: true }) }

function writeFileAtomic(file, buffer) {
  const tmp = `${file}.purge-${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, buffer); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}

function findSessionDirs(home, id) {
  const root = path.join(home, 'sessions')
  const hits = []
  if (!fs.existsSync(root)) return hits
  for (const ws of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    const dir = path.join(root, ws.name, id)
    if (fs.existsSync(dir)) hits.push({ ws: ws.name, dir })
  }
  return hits
}

function projcacheFile(home, id) {
  return path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
}

/** 等 DSH 退出：主路径按 pid；拿不到 pid 时退化为「连续 N 次独占打开成功且 size 不变」。 */
async function waitForExit(queue, opts, home) {
  const startedAt = Date.now()
  const deadline = startedAt + opts.maxWaitMs
  const pid = Number(queue.dsh_pid) || 0
  const log = queue.log
  let fallbackHits = 0
  let lastSize = -1
  let lastReason = pid ? 'pid-alive' : 'fallback-waiting'

  note(home, { event: 'wait-start', dsh_pid: pid || null, mode: pid ? 'pid' : 'fallback', log })
  while (Date.now() < deadline) {
    if (pid) {
      if (!pidAlive(pid)) {
        // 进程已退出：最多再等 flushMs，但一旦能独占打开就立刻继续（正常关机时几乎无额外延迟）。
        const flushDeadline = Date.now() + (queue.apply_now ? 0 : opts.flushMs)
        let opened = false
        while (Date.now() < flushDeadline) {
          if (pidAlive(pid)) break
          if (tryOpenExclusive(log)) { opened = true; break }
          await sleep(100)
        }
        if (!pidAlive(pid)) return { mode: 'pid-gone', waitedMs: Date.now() - startedAt, opened }
        lastReason = 'pid-reappeared'
      } else {
        lastReason = 'pid-alive'
      }
      await sleep(opts.pollMs)
      continue
    }
    // 退化模式：无法可靠拿到 pid 时，要求连续 fallbackNeed 次「可独占打开 + 大小未变」
    let size = -1
    try { size = fs.statSync(log).size } catch { size = -1 }
    if (size >= 0 && tryOpenExclusive(log) && size === lastSize) fallbackHits++
    else fallbackHits = 0
    lastSize = size
    lastReason = `fallback-hits=${fallbackHits}`
    if (fallbackHits >= opts.fallbackNeed) return { mode: 'fallback-stable', waitedMs: Date.now() - startedAt }
    await sleep(opts.fallbackMs)
  }
  return { mode: 'timeout', waitedMs: Date.now() - startedAt, lastReason }
}

/** 执行前的兜底确认：连续两次可独占打开且 size 不变。 */
async function confirmWritable(log, opts) {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (tryOpenExclusive(log)) {
      const first = fs.statSync(log).size
      await sleep(opts.confirmGapMs)
      if (fs.statSync(log).size === first && tryOpenExclusive(log)) return true
    }
    await sleep(500)
  }
  return false
}

function writeResult(queue, result) {
  const target = queue.result_path || path.join(queue.dsh_home, 'supervisor-purge-last-result.json')
  result.result_path = target
  writeJsonAtomic(target, result)
  if (result.backup_dir) writeJsonAtomic(path.join(result.backup_dir, 'result.json'), result)
  return result
}

async function run(queueFile) {
  const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'))
  const home = path.resolve(queue.dsh_home || path.join(os.homedir(), '.dsh'))
  const opts = {
    pollMs: Number(queue.poll_ms ?? process.env.PURGE_POLL_MS ?? DEFAULTS.pollMs),
    maxWaitMs: Number(queue.max_wait_ms ?? process.env.PURGE_MAX_WAIT_MS ?? DEFAULTS.maxWaitMs),
    flushMs: Number(queue.flush_ms ?? process.env.PURGE_FLUSH_MS ?? DEFAULTS.flushMs),
    fallbackMs: Number(queue.fallback_ms ?? process.env.PURGE_FALLBACK_MS ?? DEFAULTS.fallbackMs),
    fallbackNeed: Number(queue.fallback_need ?? DEFAULTS.fallbackNeed),
    confirmGapMs: Number(queue.confirm_gap_ms ?? DEFAULTS.confirmGapMs),
  }
  const base = {
    ok: false,
    helper_pid: process.pid,
    queue: path.resolve(queueFile),
    created_at: queue.created_at || null,
    started_at: iso(),
    log: queue.log || null,
    dsh_home: home,
    dsh_pid: Number(queue.dsh_pid) || null,
    apply_now: !!queue.apply_now,
    ids: (queue.ids || []).map(String),
    keep: (queue.keep || []).map(String),
  }
  const fail = (reason, extra = {}) => writeResult(queue, { ...base, ...extra, reason, finished_at: iso() })

  if (!base.log || !fs.existsSync(base.log)) return fail('log-not-found')
  let ids = base.ids.filter(id => !base.keep.includes(id))
  if (!ids.length) return fail('nothing-to-purge')

  const wait = await waitForExit({ ...queue, log: base.log }, opts, home)
  if (wait.mode === 'timeout') {
    note(home, { event: 'timeout', waited_ms: wait.waitedMs, last: wait.lastReason })
    return fail('timeout', { wait_mode: wait.mode, waited_ms: wait.waitedMs })
  }
  if (!await confirmWritable(base.log, opts)) {
    note(home, { event: 'lock-not-released' })
    return fail('log-still-locked', { wait_mode: wait.mode, waited_ms: wait.waitedMs })
  }

  // DSH 退出前可能又有新的 supervisor_purge 合并进同一个队列：执行前重读最新 ids/keep。
  try {
    const latest = JSON.parse(fs.readFileSync(queueFile, 'utf8'))
    const latestKeep = (latest.keep || base.keep).map(String)
    ids = (latest.ids || base.ids).map(String).filter(id => !latestKeep.includes(id))
    base.ids = ids.length ? ids : base.ids
    base.keep = latestKeep
  } catch { /* 队列损坏时用启动快照 */ }
  if (!ids.length) return fail('nothing-to-purge-after-merge', { wait_mode: wait.mode })

  const raw = fs.readFileSync(base.log)
  const decoded = decodeFrames(raw)
  const lines = splitLines(decoded.text)
  const plan = planRewrite(lines, ids, base.keep)
  const counts = {
    frames_in: decoded.frames,
    bad_frames_in: decoded.bad,
    events_in: lines.length,
    events_out: plan.kept.length,
    events_delta: plan.kept.length - lines.length,
    catalog_in: plan.catalogIn,
    catalog_out: plan.catalogIn - plan.removed.length,
    catalog_removed: plan.removed.length,
    wait_mode: wait.mode,
    waited_ms: wait.waitedMs,
  }
  note(home, { event: 'rewrite-plan', ...counts })

  if (decoded.bad > 0) return fail('bad-frames', counts) // 有坏帧时不重写，避免丢数据

  const stamp = iso().replace(/[:.]/g, '-')
  const backupDir = path.join(home, 'backups', `purge-${stamp}`)
  fs.mkdirSync(path.join(backupDir, 'sessions'), { recursive: true })

  if (plan.removed.length === 0) {
    // 幂等：日志里已经没有命中事件，不重写文件，但仍移动残留目录/缓存
    const moved = moveStorage(home, backupDir, ids)
    const result = writeResult(queue, {
      ...base, ...counts, ok: true, reason: 'noop-already-purged',
      backup_dir: backupDir, backup_log: null, manifest: null,
      kept_events_sha256: plan.keptHash, ...moved, finished_at: iso(),
    })
    return result
  }

  fs.copyFileSync(base.log, path.join(backupDir, 'session.v4.jsonl.zstd.bak'))
  const manifest = {
    created_at: iso(),
    log: base.log,
    backup_log: path.join(backupDir, 'session.v4.jsonl.zstd.bak'),
    dsh_home: home,
    dsh_pid: base.dsh_pid,
    ids, keep: base.keep,
    removed: plan.removed,
    counts,
    rollback: [
      `copy "${path.join(backupDir, 'session.v4.jsonl.zstd.bak')}" "${base.log}"`,
      '按 session_dirs / projcache 把备份目录里的文件移回原位',
    ],
  }
  writeJsonAtomic(path.join(backupDir, 'manifest.json'), manifest)

  const encoded = encodeFrames(plan.kept)
  writeFileAtomic(base.log, encoded)

  // 重写后校验：帧可解码、事件数一致、非 catalog 内容哈希一致、命中 catalog 已消失
  const verifyDecoded = decodeFrames(fs.readFileSync(base.log))
  const verifyLines = splitLines(verifyDecoded.text)
  const verify = planRewrite(verifyLines, ids, base.keep)
  const verified = verifyDecoded.bad === 0 && verifyLines.length === plan.kept.length &&
    verify.removed.length === 0 && verify.keptHash === plan.keptHash

  if (!verified) {
    fs.copyFileSync(path.join(backupDir, 'session.v4.jsonl.zstd.bak'), base.log) // 回滚
    note(home, { event: 'verify-failed-rolled-back', verify_bad: verifyDecoded.bad, verify_events: verifyLines.length })
    return fail('verify-failed-rolled-back', { ...counts, backup_dir: backupDir, manifest: path.join(backupDir, 'manifest.json') })
  }

  const moved = moveStorage(home, backupDir, ids)
  writeJsonAtomic(path.join(backupDir, 'manifest.json'), { ...manifest, ...moved, verified: true, finished_at: iso() })
  const result = writeResult(queue, {
    ...base, ...counts, ok: true, reason: 'done',
    backup_dir: backupDir,
    backup_log: path.join(backupDir, 'session.v4.jsonl.zstd.bak'),
    manifest: path.join(backupDir, 'manifest.json'),
    kept_events_sha256: plan.keptHash,
    removed: plan.removed,
    ...moved,
    finished_at: iso(),
  })
  note(home, { event: 'done', removed: plan.removed.length, events_out: plan.kept.length, backup_dir: backupDir })
  return result
}

/** 把命中的子会话目录与 projcache 移入备份目录。 */
function moveStorage(home, backupDir, ids) {
  const dirsMoved = []
  const projMoved = []
  const missing = []
  for (const id of ids) {
    const hits = findSessionDirs(home, id)
    if (!hits.length) missing.push(id)
    for (const hit of hits) {
      const targetDir = path.join(backupDir, 'sessions', hit.ws)
      fs.mkdirSync(targetDir, { recursive: true })
      fs.renameSync(hit.dir, path.join(targetDir, id))
      dirsMoved.push({ id, ws: hit.ws })
    }
    const proj = projcacheFile(home, id)
    if (fs.existsSync(proj)) {
      const target = path.join(backupDir, 'projcache')
      fs.mkdirSync(target, { recursive: true })
      fs.renameSync(proj, path.join(target, `${id}.json`))
      projMoved.push(id)
    }
  }
  return { dirs_moved: dirsMoved, projcache_moved: projMoved, missing_storage: missing }
}

async function main() {
  const queueFile = process.argv[2]
  if (!queueFile) {
    console.error('session-purge: 用法 node lib/session-purge.mjs <queue.json>')
    process.exit(2)
  }
  try {
    const result = await run(queueFile)
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.ok ? 0 : (result.reason === 'timeout' ? 3 : 4))
  } catch (error) {
    console.error(`session-purge: ${error?.stack || error}`)
    process.exit(4)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main()
}
