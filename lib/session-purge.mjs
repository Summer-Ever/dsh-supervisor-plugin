#!/usr/bin/env node
/**
 * session-purge — supervisor_purge 的后台执行端（detached helper）。
 *
 * 背景：DSH 运行期间会持续追加会话日志（session.v4.jsonl.zstd），且没有删除子智能体的 API。
 * 本 helper 由插件以 detached 方式启动，排队后轮询等待「DSH 宿主进程退出」，确认日志不再被
 * 占用后才重写：只删 `type === "subagent/catalog"` 且 childId 命中 ids 的事件；
 *
 * 删除后必须重排剩余事件的 seq（DSH 的加载契约要求 seq == 事件下标、从 0 连续），并把两类
 * 引用重映射到新 seq（`data.headerSeq` 与顶层 `sourceEventSeqs`）。任何引用无法映射都
 * fail-closed（不写日志）。种子日志的继承前缀（seq 0..inherited 标记）与切点保持不变。
 *
 * 随后把命中的 sessions/<ws>/<id> 与 storages/session_projcache/sessions/<id>.json 移入备份
 * （`delete_storage === false` 的目标只重写日志，归档场景要保留会话文件）。
 *
 * 用法：node lib/session-purge.mjs <queue.json>
 *
 * 队列文件字段（由 src/purge.mjs 写入）：
 *   v1：{ version:1, created_at, dsh_home, log, ids, keep, delete_storage?, dsh_pid, apply_now, result_path }
 *   v2：{ version:2, ..., targets:[{ log, ids, keep, delete_storage }], log, ids, keep, ... }
 *   两种版本都支持；v2 的顶层 log/ids/keep 是首个 target 的兼容副本。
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

/** 物理头判定：与 DSH persistence 的 isHeaderLine / v4 头必填字段一致。 */
function isHeader(value) {
  return !!value && typeof value === 'object' && value.type === 'session' &&
    Number.isSafeInteger(value.version) && typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.isSeeded === 'boolean' && Number.isSafeInteger(value.delegationDepth)
}

/** 行数组的 sha256（与 kept.join('\n') 等价，但避免拼接出几十 MB 的临时字符串）。 */
function hashLines(lines) {
  const hash = crypto.createHash('sha256')
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) hash.update('\n')
    hash.update(lines[i])
  }
  return hash.digest('hex')
}

/** 把单个旧 seq 映射为新 seq；引用必须存在且严格更早，否则 fail-closed。 */
function mapRefValue(value, seqMap, newSeq) {
  if (!Number.isSafeInteger(value)) throw new Error(`引用 seq 不是整数：${JSON.stringify(value)}`)
  if (!seqMap.has(value)) throw new Error(`引用的 seq ${value} 不存在（已被删除或日志本来缺失）`)
  const mapped = seqMap.get(value)
  if (mapped >= newSeq) throw new Error(`引用的 seq ${value} → ${mapped} 不早于当前事件 seq ${newSeq}`)
  return mapped
}

/**
 * 递归重映射引用：只认键名 `headerSeq`（整数）与 `sourceEventSeqs`（整数数组），
 * 不碰数据里其它叫 seq 的字段。返回发生变化的位置数。
 */
function remapReferences(node, seqMap, newSeq, onRemap) {
  if (!node || typeof node !== 'object') return 0
  let changed = 0
  for (const [key, value] of Object.entries(node)) {
    if (key === 'headerSeq') {
      const mapped = mapRefValue(value, seqMap, newSeq)
      if (mapped !== value) { node[key] = mapped; onRemap('headerSeq', value, mapped); changed++ }
    } else if (key === 'sourceEventSeqs') {
      if (!Array.isArray(value)) throw new Error(`seq=${newSeq} 的 sourceEventSeqs 不是数组`)
      let changedItems = 0
      const next = value.map(item => {
        const mapped = mapRefValue(item, seqMap, newSeq)
        if (mapped !== item) changedItems++
        return mapped
      })
      if (changedItems) {
        onRemap('sourceEventSeqs', value, next)
        changed += changedItems
      }
      node[key] = next
    } else {
      changed += remapReferences(value, seqMap, newSeq, onRemap)
    }
  }
  return changed
}

/**
 * 只改信封 seq 的快速路径：日志行形如 `{"type":"...","seq":N,"time":...,"data":...}`，
 * 在 type 之后就地替换数字，其余字节完全不动（比整行 JSON.stringify 快得多）。
 * 任何不符合该形状的行回退到 JSON.stringify。
 */
function serializeEvent(event, line, oldSeq, newSeq, refsChanged) {
  if (refsChanged === 0 && newSeq !== oldSeq) {
    const token = `"seq":${oldSeq}`
    const at = line.indexOf(token)
    if (at !== -1 && at < 80 && /^\{"type":"[^"]*",$/.test(line.slice(0, at)) &&
      (line[at + token.length] === ',' || line[at + token.length] === '}')) {
      return `${line.slice(0, at)}"seq":${newSeq}${line.slice(at + token.length)}`
    }
  }
  return JSON.stringify(event)
}

/**
 * 计算重写后的行：删除命中的 catalog 事件，并把剩余事件的 seq 重排为从 0 连续，
 * 同时把 headerSeq / sourceEventSeqs 引用重映射到新 seq。
 *
 * 种子日志（header.isSeeded === true）的 seq 0..cut 是继承前缀（cut = inherited 的
 * session/end-seed 事件 seq，DSH 以它为种子切点），这段与切点必须原样保留，只重排 cut 之后；
 * 非种子日志的 cut = -1，全部事件都重排。
 *
 * 返回：{ kept, keptHash, removed, catalogIn, renumberedFrom, renumberedTo,
 *         headerSeqRemapped, sourceEventSeqRemapped, seeded, seedCut }
 */
export function planRewrite(lines, ids, keep) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('日志为空，无法重写')
  let header
  try { header = JSON.parse(lines[0]) } catch { throw new Error('首行不是合法 JSON 头') }
  if (!isHeader(header)) throw new Error('首行不是 session 头（type/version/id/isSeeded/delegationDepth）')

  const keepSet = new Set((keep || []).map(String))
  const purgeSet = new Set((ids || []).map(String).filter(id => !keepSet.has(id)))

  // 先解析全部事件并校验信封，避免删到一半才发现坏行。
  const events = []
  let catalogIn = 0
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    let event
    try { event = JSON.parse(line) } catch { throw new Error(`第 ${i + 1} 行不是合法 JSON`) }
    if (!Number.isSafeInteger(event?.seq) || event.seq < 0) throw new Error(`第 ${i + 1} 行 seq 非法：${JSON.stringify(event?.seq)}`)
    if (typeof event.type !== 'string' || !event.type) throw new Error(`第 ${i + 1} 行 type 非法`)
    if (event.data === undefined) throw new Error(`第 ${i + 1} 行缺少 data`)
    if (event.type === 'subagent/catalog') catalogIn++
    events.push({ line, event, oldSeq: event.seq })
  }

  let seedCut = -1
  if (header.isSeeded === true) {
    let markerAt = -1
    for (let i = 0; i < events.length; i++) {
      const event = events[i].event
      if (event.type === 'session/end-seed' && event?.data?.inherited === true) {
        if (markerAt !== -1) throw new Error('种子日志包含多个 inherited 的 session/end-seed 标记，拒绝重写')
        markerAt = i
      }
    }
    if (markerAt === -1) throw new Error('种子日志缺少 inherited 的 session/end-seed 标记，拒绝重写')
    seedCut = events[markerAt].oldSeq
    if (seedCut !== markerAt) throw new Error('种子日志 inherited 标记位置与 seq 不一致，拒绝重写')
    for (let i = 0; i <= markerAt; i++) {
      if (events[i].oldSeq !== i) throw new Error('种子日志继承前缀 seq 不连续，拒绝重写')
    }
  }

  const removed = []
  const seqMap = new Map()
  const keptEvents = []
  let nextSuffixSeq = seedCut + 1
  for (let i = 0; i < events.length; i++) {
    const item = events[i]
    const { event, oldSeq } = item
    if (event.type === 'subagent/catalog') {
      const id = catalogIdOf(event)
      // 继承前缀属于父会话历史，既不删也不重排（否则会破坏种子切点）。
      if (i > seedCut && purgeSet.has(id)) {
        removed.push({ id, name: event?.data?.name ?? null, seq: oldSeq })
        continue
      }
    }
    const newSeq = i <= seedCut ? oldSeq : nextSuffixSeq++
    if (seqMap.has(oldSeq)) throw new Error(`事件 seq 重复：${oldSeq}`)
    seqMap.set(oldSeq, newSeq)
    keptEvents.push({ ...item, newSeq })
  }

  let headerSeqRemapped = 0
  let sourceEventSeqRemapped = 0
  const kept = []
  for (const item of keptEvents) {
    const { line, event, oldSeq, newSeq } = item
    let refsChanged = 0
    if (line.includes('"headerSeq":') || line.includes('"sourceEventSeqs":')) {
      refsChanged = remapReferences(event, seqMap, newSeq, (key, before, after) => {
        if (key === 'headerSeq') headerSeqRemapped++
        else sourceEventSeqRemapped += after.filter((value, index) => value !== before[index]).length
        item.refs = item.refs || []
        item.refs.push({ key, before, after })
      })
    }
    if (newSeq !== oldSeq) event.seq = newSeq
    kept.push(serializeEvent(event, line, oldSeq, newSeq, refsChanged))
  }

  return {
    kept: [lines[0], ...kept],
    keptHash: hashLines([lines[0], ...kept]),
    removed,
    catalogIn,
    renumberedFrom: lines.length - 1,
    renumberedTo: kept.length,
    headerSeqRemapped,
    sourceEventSeqRemapped,
    seeded: header.isSeeded === true,
    seedCut,
  }
}

/**
 * 校验一份日志行是否满足 DSH 加载契约（不抛异常，返回 { ok, reason?, events? }）：
 *  - 第 0 行是 session 头；
 *  - 自第 1 行起 event.seq === index（0 起连续、无重复），type 非空、data 存在；
 *  - 每个 headerSeq / sourceEventSeqs 都是整数、指向存在的更早事件。
 */
export function assertLogInvariants(lines) {
  try {
    if (!Array.isArray(lines) || lines.length === 0) return { ok: false, reason: '日志为空' }
    let header
    try { header = JSON.parse(lines[0]) } catch { return { ok: false, reason: '第 0 行不是合法 JSON 头' } }
    if (!isHeader(header)) return { ok: false, reason: '第 0 行不是 session 头（type/version/id/isSeeded/delegationDepth）' }

    const events = []
    const seqs = new Set()
    for (let i = 1; i < lines.length; i++) {
      let event
      try { event = JSON.parse(lines[i]) } catch { return { ok: false, reason: `第 ${i} 行不是合法 JSON` } }
      if (typeof event?.type !== 'string' || !event.type) return { ok: false, reason: `第 ${i} 行 type 非法` }
      if (event.data === undefined) return { ok: false, reason: `第 ${i} 行缺少 data` }
      if (!Number.isSafeInteger(event.seq) || event.seq < 0) return { ok: false, reason: `第 ${i} 行 seq 非法：${JSON.stringify(event?.seq)}` }
      if (event.seq !== i - 1) return { ok: false, reason: `第 ${i} 行 seq=${event.seq}，应为 ${i - 1}（seq 必须从 0 连续）` }
      if (seqs.has(event.seq)) return { ok: false, reason: `第 ${i} 行 seq=${event.seq} 重复` }
      seqs.add(event.seq)
      events.push({ event, line: lines[i] })
    }

    for (const { event, line } of events) {
      if (!line.includes('"headerSeq":') && !line.includes('"sourceEventSeqs":')) continue
      const refs = []
      collectReferences(event, refs)
      for (const { key, value } of refs) {
        const list = Array.isArray(value) ? value : [value]
        for (const ref of list) {
          if (!Number.isSafeInteger(ref)) return { ok: false, reason: `seq=${event.seq} 的 ${key} 引用不是整数：${JSON.stringify(ref)}` }
          if (!seqs.has(ref)) return { ok: false, reason: `seq=${event.seq} 的 ${key} 引用 ${ref} 不存在` }
          if (ref >= event.seq) return { ok: false, reason: `seq=${event.seq} 的 ${key} 引用 ${ref} 不指向更早事件` }
        }
      }
    }
    return { ok: true, events: events.length }
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) }
  }
}

function collectReferences(node, out) {
  if (!node || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    if (key === 'headerSeq' || key === 'sourceEventSeqs') out.push({ key, value })
    else collectReferences(value, out)
  }
}

/** 读回并统计仍残留的命中 catalog（只解析疑似 catalog 行，避免全量重解析）。 */
function lingeringCatalogIds(lines, ids) {
  const hit = new Set(ids.map(String))
  const found = []
  for (const line of lines) {
    if (!line.includes('subagent/catalog')) continue
    try {
      const event = JSON.parse(line)
      if (event?.type === 'subagent/catalog' && hit.has(catalogIdOf(event))) found.push(catalogIdOf(event))
    } catch { /* 不是 catalog 行 */ }
  }
  return found
}

function ensureDir(file) { fs.mkdirSync(path.dirname(file), { recursive: true }) }

function writeFileAtomic(file, buffer) {
  const tmp = `${file}.purge-${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, buffer); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}

/** 校验某路径的父目录已存在且落在 home 之下（防 symlink 逃逸：目标本身在 home 内，但其父目录被链到外部）。 */
function assertRealParentInside(home, file, field) {
  assertInsideHome(home, file, field)
  let real
  try { real = fs.realpathSync(path.dirname(file)) } catch { return } // 父目录不存在时由后续 mkdir 负责
  if (!isInside(home, real)) {
    throw new Error(`${field} 越界：${file} 的父目录实际指向 ${real}，不在 DSH_HOME（${path.resolve(String(home))}）之内，已拒绝`)
  }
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

// ---------------------------------------------------------------------------
// 队列归一化：v1（单目标）与 v2（targets 数组）都读成统一的 target 列表
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 路径限定（与 src/purge.mjs 的 isInside 同语义）：日志与备份目标必须在 DSH_HOME 之下。
// 入队端已校验；这里做执行端二次校验，防止队列文件被外部改写后驱动任意 rename/写入。
// ---------------------------------------------------------------------------
function isInside(root, candidate) {
  const base = path.resolve(String(root))
  const target = path.resolve(String(candidate))
  const rel = path.relative(base, target)
  if (rel === '') return true
  if (path.isAbsolute(rel)) return false
  return !rel.startsWith('..') && rel !== '..'
}

function assertInsideHome(home, candidate, field) {
  if (!candidate) return null
  if (!isInside(home, candidate)) {
    throw new Error(`${field} 越界：${path.resolve(String(candidate))} 不在 DSH_HOME（${path.resolve(String(home))}）之内，已拒绝`)
  }
  return path.resolve(String(candidate))
}

function normalizeQueueTargets(queue) {
  const list = Array.isArray(queue.targets) && queue.targets.length
    ? queue.targets
    : [{ log: queue.log, ids: queue.ids, keep: queue.keep, delete_storage: queue.delete_storage }]
  return list.map((target, index) => ({
    index,
    log: target.log ? path.resolve(String(target.log)) : null,
    ids: (target.ids || []).map(String),
    keep: (target.keep || []).map(String),
    deleteStorage: target.delete_storage !== false,
  }))
}

/** 执行前重读队列，把 DSH 退出前新合并进来的 ids/keep 并到对应 log 的 target 上。 */
function mergeLatestQueue(queueFile, targets) {
  let latest = null
  try { latest = JSON.parse(fs.readFileSync(queueFile, 'utf8')) } catch { return targets }
  const latestTargets = normalizeQueueTargets(latest)
  for (const target of targets) {
    const fresh = latestTargets.find(item => item.log === target.log)
    if (!fresh) continue
    target.keep = fresh.keep
    target.ids = fresh.ids.filter(id => !fresh.keep.includes(id))
    target.deleteStorage = fresh.deleteStorage
  }
  return targets
}

/** 等 DSH 退出：主路径按 pid；拿不到 pid 时退化为「所有目标日志连续 N 次独占打开成功且 size 不变」。 */
async function waitForExit(targets, queue, opts, home) {
  const startedAt = Date.now()
  const deadline = startedAt + opts.maxWaitMs
  const pid = Number(queue.dsh_pid) || 0
  let fallbackHits = 0
  const lastSizes = new Map(targets.map(target => [target.log, -1]))
  let lastReason = pid ? 'pid-alive' : 'fallback-waiting'

  const allWritable = () => targets.every(target => tryOpenExclusive(target.log))

  note(home, {
    event: 'wait-start', dsh_pid: pid || null, mode: pid ? 'pid' : 'fallback',
    targets: targets.map(target => target.log),
  })
  while (Date.now() < deadline) {
    if (pid) {
      if (!pidAlive(pid)) {
        // 进程已退出：最多再等 flushMs，但一旦能独占打开就立刻继续（正常关机时几乎无额外延迟）。
        const flushDeadline = Date.now() + (queue.apply_now ? 0 : opts.flushMs)
        let opened = false
        while (Date.now() < flushDeadline) {
          if (pidAlive(pid)) break
          if (allWritable()) { opened = true; break }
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
    // 退化模式：无法可靠拿到 pid 时，要求连续 fallbackNeed 次「全部可独占打开 + 大小未变」
    let stable = true
    for (const target of targets) {
      let size = -1
      try { size = fs.statSync(target.log).size } catch { size = -1 }
      if (!(size >= 0 && tryOpenExclusive(target.log) && size === lastSizes.get(target.log))) stable = false
      lastSizes.set(target.log, size)
    }
    if (stable) fallbackHits++
    else fallbackHits = 0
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

/** 把命中的子会话目录与 projcache 移入备份目录；`deleteStorage === false` 时保留会话文件。 */
function moveStorage(home, backupDir, ids, deleteStorage) {
  if (!deleteStorage) {
    return { dirs_moved: [], projcache_moved: [], missing_storage: [], storage_kept: true }
  }
  const dirsMoved = []
  const projMoved = []
  const missing = []
  for (const id of ids) {
    const hits = findSessionDirs(home, id)
    if (!hits.length) missing.push(id)
    for (const hit of hits) {
      const targetDir = path.join(backupDir, 'sessions', hit.ws)
      assertInsideHome(home, hit.dir, 'session_dir')
      assertRealParentInside(home, path.join(targetDir, id), 'backup_target')
      fs.mkdirSync(targetDir, { recursive: true })
      fs.renameSync(hit.dir, path.join(targetDir, id))
      dirsMoved.push({ id, ws: hit.ws })
    }
    const proj = projcacheFile(home, id)
    if (fs.existsSync(proj)) {
      const target = path.join(backupDir, 'projcache')
      assertRealParentInside(home, path.join(target, `${id}.json`), 'backup_target')
      fs.mkdirSync(target, { recursive: true })
      fs.renameSync(proj, path.join(target, `${id}.json`))
      projMoved.push(id)
    }
  }
  return { dirs_moved: dirsMoved, projcache_moved: projMoved, missing_storage: missing }
}

/**
 * 重写单个 target 的日志。失败返回 { ok:false, reason } 且绝不留下半成品：
 * 写回后任何校验失败都会用备份覆盖回原文件。
 */
async function rewriteTarget(target, opts, home, stamp, wait) {
  const { log, keep, deleteStorage } = target
  const ids = target.ids.filter(id => !keep.includes(id))
  const resultBase = {
    log,
    ids,
    keep,
    delete_storage: deleteStorage,
    wait_mode: wait.mode,
    waited_ms: wait.waitedMs,
  }

  if (!await confirmWritable(log, opts)) {
    note(home, { event: 'lock-not-released', log })
    return { ...resultBase, ok: false, reason: 'log-still-locked' }
  }

  let raw
  try { raw = fs.readFileSync(log) } catch { return { ...resultBase, ok: false, reason: 'log-not-found' } }
  const decoded = decodeFrames(raw)
  const lines = splitLines(decoded.text)
  let plan
  try {
    plan = planRewrite(lines, ids, keep)
  } catch (error) {
    note(home, { event: 'plan-failed', log, error: String(error?.message || error) })
    return { ...resultBase, ok: false, reason: 'plan-failed', error: String(error?.message || error) }
  }

  const counts = {
    frames_in: decoded.frames,
    bad_frames_in: decoded.bad,
    events_in: lines.length,
    events_out: plan.kept.length,
    events_delta: plan.kept.length - lines.length,
    catalog_in: plan.catalogIn,
    catalog_out: plan.catalogIn - plan.removed.length,
    catalog_removed: plan.removed.length,
    renumbered_from: plan.renumberedFrom,
    renumbered_to: plan.renumberedTo,
    header_seq_remapped: plan.headerSeqRemapped,
    source_event_seq_remapped: plan.sourceEventSeqRemapped,
    seeded: plan.seeded,
    seed_cut: plan.seedCut,
  }
  note(home, { event: 'rewrite-plan', log, ...counts })

  if (decoded.bad > 0) return { ...resultBase, ...counts, ok: false, reason: 'bad-frames' }

  const backupDir = path.join(home, 'backups', `purge-${stamp}-t${target.index + 1}`)
  assertInsideHome(home, backupDir, 'backup_dir')
  fs.mkdirSync(path.join(backupDir, 'sessions'), { recursive: true })

  if (plan.removed.length === 0) {
    // 幂等：日志里已经没有命中事件，不重写文件，但仍移动残留目录/缓存
    const moved = moveStorage(home, backupDir, ids, deleteStorage)
    return {
      ...resultBase, ...counts, ok: true, reason: 'noop-already-purged',
      backup_dir: backupDir, backup_log: null, manifest: null,
      kept_events_sha256: plan.keptHash, ...moved,
    }
  }

  const backupLog = path.join(backupDir, 'session.v4.jsonl.zstd.bak')
  fs.copyFileSync(log, backupLog)
  const manifest = {
    created_at: iso(),
    log,
    backup_log: backupLog,
    dsh_home: home,
    dsh_pid: Number(opts.dsh_pid) || null,
    ids, keep,
    delete_storage: deleteStorage,
    removed: plan.removed,
    counts,
    rollback: [
      `copy "${backupLog}" "${log}"`,
      '按 session_dirs / projcache 把备份目录里的文件移回原位',
    ],
  }
  writeJsonAtomic(path.join(backupDir, 'manifest.json'), manifest)

  ensureDir(log)
  assertRealParentInside(home, log, 'logPath')
  writeFileAtomic(log, encodeFrames(plan.kept))

  // 写回后校验：帧可解码 + seq 连续/引用合法 + 行数一致 + 内容哈希一致 + 命中 catalog 已消失
  const verifyDecoded = decodeFrames(fs.readFileSync(log))
  const verifyLines = splitLines(verifyDecoded.text)
  const invariants = assertLogInvariants(verifyLines)
  const lingering = lingeringCatalogIds(verifyLines, ids)
  const verified = verifyDecoded.bad === 0 &&
    invariants.ok &&
    verifyLines.length === plan.kept.length &&
    verifyLines[0] === lines[0] &&
    hashLines(verifyLines) === plan.keptHash &&
    lingering.length === 0

  if (!verified) {
    fs.copyFileSync(backupLog, log) // 回滚
    const reason = !invariants.ok ? `invariants: ${invariants.reason}`
      : lingering.length ? `catalog 残留 ${lingering.join(',')}`
        : hashLines(verifyLines) !== plan.keptHash ? '内容哈希不一致' : '行数/帧校验失败'
    note(home, { event: 'verify-failed-rolled-back', log, reason, verify_inputs: verifyDecoded.frames })
    return {
      ...resultBase, ...counts, ok: false, reason: 'verify-failed-rolled-back',
      error: reason, backup_dir: backupDir, manifest: path.join(backupDir, 'manifest.json'),
    }
  }

  const moved = moveStorage(home, backupDir, ids, deleteStorage)
  writeJsonAtomic(path.join(backupDir, 'manifest.json'), {
    ...manifest, ...moved, verified: true, invariants: invariants.reason || 'ok', finished_at: iso(),
  })
  note(home, {
    event: 'done', log, removed: plan.removed.length, events_out: plan.kept.length,
    renumbered: plan.renumberedTo, header_seq_remapped: plan.headerSeqRemapped,
    backup_dir: backupDir,
  })
  return {
    ...resultBase, ...counts, ok: true, reason: 'done',
    backup_dir: backupDir,
    backup_log: backupLog,
    manifest: path.join(backupDir, 'manifest.json'),
    kept_events_sha256: plan.keptHash,
    removed: plan.removed,
    ...moved,
  }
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
  const targets = normalizeQueueTargets(queue)
  const base = {
    ok: false,
    helper_pid: process.pid,
    queue: path.resolve(queueFile),
    created_at: queue.created_at || null,
    started_at: iso(),
    log: queue.log || targets[0]?.log || null,
    dsh_home: home,
    dsh_pid: Number(queue.dsh_pid) || null,
    apply_now: !!queue.apply_now,
    ids: (queue.ids || targets[0]?.ids || []).map(String),
    keep: (queue.keep || targets[0]?.keep || []).map(String),
    version: Number(queue.version) || 1,
    targets: targets.map(target => ({
      log: target.log, ids: target.ids, keep: target.keep, delete_storage: target.deleteStorage,
    })),
  }
  const fail = (reason, extra = {}) => writeResult(queue, { ...base, ...extra, reason, finished_at: iso() })

  // 只有真实存在日志的目标可执行；缺失日志的目标记为 skipped，不阻塞其它目标。
  const runnable = targets.filter(target => target.log && fs.existsSync(target.log))
  const skipped = targets
    .filter(target => !runnable.includes(target))
    .map(target => ({ log: target.log, reason: 'log-not-found' }))
  if (!runnable.length) return fail('log-not-found', { targets_skipped: skipped })
  // 执行端二次校验：队列文件可能已被外部改写，任何越界的 log 一律不碰（记为 rejected，不阻塞其它目标）。
  const accepted = []
  const rejected = []
  for (const target of runnable) {
    try {
      assertInsideHome(home, target.log, 'logPath')
      accepted.push(target)
    } catch (error) {
      rejected.push({ log: target.log, reason: String(error?.message || error) })
    }
  }
  if (rejected.length) note(home, { event: 'path-rejected', rejected })
  const withWork = accepted.filter(target => target.ids.some(id => !target.keep.includes(id)))
  if (!withWork.length) {
    return fail(rejected.length ? 'path-rejected' : 'nothing-to-purge', { targets_skipped: skipped, targets_rejected: rejected })
  }

  const wait = await waitForExit(withWork, queue, opts, home)
  if (wait.mode === 'timeout') {
    note(home, { event: 'timeout', waited_ms: wait.waitedMs, last: wait.lastReason })
    return fail('timeout', { wait_mode: wait.mode, waited_ms: wait.waitedMs })
  }

  // DSH 退出前可能又有新的 supervisor_purge 合并进同一个队列：执行前重读最新 ids/keep。
  mergeLatestQueue(queueFile, withWork)
  const mergedWork = withWork.filter(target => target.ids.some(id => !target.keep.includes(id)))
  if (!mergedWork.length) return fail('nothing-to-purge-after-merge', { wait_mode: wait.mode })

  const stamp = iso().replace(/[:.]/g, '-')
  const results = []
  for (const target of mergedWork) {
    results.push(await rewriteTarget(target, { ...opts, dsh_pid: base.dsh_pid, apply_now: base.apply_now }, home, stamp, wait))
  }

  for (const result of results) {
    if (!result.backup_dir) continue
    try { writeJsonAtomic(path.join(result.backup_dir, 'result.json'), result) } catch { /* 备份目录可能已不完整 */ }
  }

  const ok = results.every(result => result.ok)
  const reason = ok ? 'done' : results.find(result => !result.ok)?.reason || 'failed'
  const top = results.length === 1
    ? { ...base, ...results[0], ok: results[0].ok, reason: results[0].reason }
    : { ...base, ok, reason, targets_run: results }
  return writeResult(queue, {
    ...top,
    targets_skipped: skipped,
    ...(rejected.length ? { targets_rejected: rejected } : {}),
    finished_at: iso(),
  })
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
