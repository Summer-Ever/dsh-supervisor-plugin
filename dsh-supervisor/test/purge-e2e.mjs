// 端到端验证：真实日志副本 + PowerShell 独占锁模拟 DSH 占用 + detached helper。
// 不写任何真实会话日志；只在 %TEMP% 下操作副本。输出 JSON 数字供汇报。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { decodeFrames, encodeFrames, planRewrite } from '../lib/session-purge.mjs'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const work = path.join(os.tmpdir(), `dsh-purge-e2e-${stamp}`)
const home = path.join(work, 'home')
const sid = 'session-39c47c59-dcfa-4dc3-92d3-8cae60da0c0a'
// 仅在本机有真实会话日志时运行：用 DSH_PURGE_TEST_LOG 指向 session.v4.jsonl.zstd；
// 未设置或文件不存在时直接跳过，避免分发包在他机误报。
const realLog = process.env.DSH_PURGE_TEST_LOG || ''
if (!realLog || !fs.existsSync(realLog)) { console.log('SKIP purge-e2e: 未设置 DSH_PURGE_TEST_LOG 或文件不存在（仅作者本机需要）'); process.exit(0) }
const keepIds = ['f07f6180', '9bec4979', '436d4fa8', 'b6aa00e8']
const selfId = '3734262b'

const report = { work, sid, steps: {}, checks: {} }
const log = (...args) => console.log(...args)

function die(message) { console.error(`FAIL: ${message}`); process.exit(2) }

/** 拷贝并把可能被截断的最后一帧去掉（DSH 可能在拷贝瞬间还在写）。 */
function copySanitized(src, dst) {
  const raw = fs.readFileSync(src)
  const positions = []
  let i = raw.indexOf(MAGIC)
  while (i !== -1) { positions.push(i); i = raw.indexOf(MAGIC, i + 4) }
  let cut = raw.length
  let lastBad = -1
  for (const pos of positions) {
    try { zlib.zstdDecompressSync(raw.subarray(pos)) } catch { cut = pos; lastBad = pos; break }
  }
  fs.writeFileSync(dst, raw.subarray(0, cut))
  return { bytes: cut, frames: positions.filter(pos => pos < cut).length, droppedTailBytes: raw.length - cut, bad: lastBad >= 0 ? 1 : 0 }
}

function sha256File(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function fileState(file) { const s = fs.statSync(file); return { size: s.size, mtimeMs: s.mtimeMs, sha256: sha256File(file) } }
function alive(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true })
    return out.split(/\r?\n/).some(line => line.includes(`"${pid}"`))
  } catch { return false }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, intervalMs = 100) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const value = predicate()
    if (value) return { value, elapsedMs: Date.now() - t0 }
    await sleep(intervalMs)
  }
  return null
}

// ---------- 准备 ----------
fs.mkdirSync(path.join(home, 'sessions', 'ws', sid), { recursive: true })
fs.mkdirSync(path.join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
if (!fs.existsSync(realLog)) die(`真实日志不存在：${realLog}`)
const copy = copySanitized(realLog, path.join(home, 'sessions', 'ws', sid, 'session.v4.jsonl.zstd'))
report.steps.copy = copy
const logFile = path.join(home, 'sessions', 'ws', sid, 'session.v4.jsonl.zstd')
let raw = fs.readFileSync(logFile)
let decoded = decodeFrames(raw)
if (decoded.bad > 0) die(`副本仍有坏帧：${decoded.bad}`)
let linesIn = decoded.text.split('\n').filter(line => line.trim())
// 验收口径是 31→4：先把本会话自身（purge-queue）的 catalog 事件从夹具中剔掉，使非自身 catalog 恰好 31 条。
const before = linesIn.length
linesIn = linesIn.filter(line => {
  try { const event = JSON.parse(line); return !(event?.type === 'subagent/catalog' && String(event?.data?.childId || '').startsWith(selfId)) } catch { return true }
})
const droppedSelf = before - linesIn.length
if (droppedSelf !== 1) die(`预期剔掉本会话 1 条 catalog 事件，实际 ${droppedSelf}`)
fs.writeFileSync(logFile, encodeFrames(linesIn))
raw = fs.readFileSync(logFile)
decoded = decodeFrames(raw)
const catalog = linesIn.map(line => { try { return JSON.parse(line) } catch { return null } })
  .filter(event => event?.type === 'subagent/catalog')
const catalogIds = [...new Set(catalog.map(event => String(event.data?.childId || '')).filter(Boolean))]
const keepFull = keepIds.map(prefix => catalogIds.find(id => id.startsWith(prefix))).filter(Boolean)
if (keepFull.length !== keepIds.length) die(`keep 前缀只匹配到 ${keepFull.length}/${keepIds.length} 个：${JSON.stringify(catalogIds)}`)
const purgeIds = catalogIds.filter(id => !keepFull.includes(id))
report.steps.fixture = { bytes: raw.length, frames: decoded.frames, events: linesIn.length, catalog: catalog.length, catalogIds: catalogIds.length, purge: purgeIds.length, keep: keepFull.length, droppedSelfCatalog: droppedSelf }
log(`fixture: ${JSON.stringify(report.steps.fixture)}`)
if (purgeIds.length !== 27) die(`预期清理 27 个，实际 ${purgeIds.length}`)
if (catalog.length !== 31) die(`预期 catalog 31，实际 ${catalog.length}`)

for (const id of purgeIds) {
  fs.mkdirSync(path.join(home, 'sessions', 'ws', id), { recursive: true })
  fs.writeFileSync(path.join(home, 'sessions', 'ws', id, 'session.v4.jsonl.zstd'), 'dummy')
  fs.writeFileSync(path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), JSON.stringify({ id }))
}

const baseline = fileState(logFile)
report.steps.baseline = baseline

// ---------- 持有者：PowerShell FileShare.None ----------
const holderPs1 = path.join(work, 'hold.ps1')
fs.writeFileSync(holderPs1, [
  'param([string]$Path)',
  '$fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
  'Write-Output "READY $PID"',
  '[Console]::Out.Flush()',
  'while ($true) { Start-Sleep -Milliseconds 500 }',
].join('\r\n'), 'utf8')
const holder = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', holderPs1, logFile], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const ready = await new Promise((resolve, reject) => {
  let buffer = ''
  const timer = setTimeout(() => reject(Error('holder READY 超时')), 15000)
  holder.stdout.on('data', chunk => { buffer += chunk; const match = buffer.match(/READY\s+(\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])) } })
  holder.on('exit', code => { clearTimeout(timer); reject(Error(`holder 提前退出 code=${code}`)) })
})
report.steps.holder = { pid: ready, expectedPid: holder.pid, lock: 'FileShare.None' }
log(`holder pid=${ready}`)

// 证明锁真的阻塞 open('r+'（Node 之间共享句柄不会阻塞，必须用 FileShare.None 模拟 DSH 的独占写）
let openBlocked = false
try { const fd = fs.openSync(logFile, 'r+'); fs.closeSync(fd) } catch { openBlocked = true }
report.checks.lockBlocksOpen = openBlocked
if (!openBlocked) die('holder 的独占锁没有阻塞 open(r+)，测试无效')

// ---------- driver：父进程只负责 enqueue 后立即退出（证明 detached） ----------
const driver = path.join(work, 'driver.mjs')
const purgeUrl = pathToFileURL(path.join(pluginRoot, 'src', 'purge.mjs')).href
fs.writeFileSync(driver, `
import { enqueuePurge } from ${JSON.stringify(purgeUrl)}
const [home, log, pid, ids, keep] = process.argv.slice(2)
const result = enqueuePurge({ ids: JSON.parse(ids), keep: JSON.parse(keep), dshHome: home, logPath: log, dshPid: Number(pid), nodeBinary: process.execPath })
console.log(JSON.stringify(result))
`, 'utf8')
const driverProc = spawn(process.execPath, [driver, home, logFile, String(ready), JSON.stringify(purgeIds), JSON.stringify(keepFull)], {
  env: { ...process.env, PURGE_POLL_MS: '250', PURGE_FLUSH_MS: '400' },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let driverOut = ''
driverProc.stdout.on('data', chunk => { driverOut += chunk })
const driverExit = await new Promise(resolve => driverProc.on('exit', code => resolve(code)))
report.steps.enqueue = JSON.parse(driverOut.trim())
report.checks.driverExited = driverExit === 0
const helperPid = report.steps.enqueue.helper_pid
await sleep(1200)
report.checks.helperAliveAfterParentExit = alive(helperPid)
log(`enqueue: ${JSON.stringify(report.steps.enqueue)}`)

// ---------- 等待期间：日志一个字节都不能变 ----------
await sleep(2200)
const lockedStat = fs.statSync(logFile)
report.checks.logUnchangedWhileLocked = lockedStat.size === baseline.size && lockedStat.mtimeMs === baseline.mtimeMs
report.checks.resultAbsentWhileLocked = !fs.existsSync(report.steps.enqueue.result_path)
report.checks.helperAliveWhileLocked = alive(helperPid)
log(`locked checks: ${JSON.stringify({ ...report.checks })}`)
if (!report.checks.logUnchangedWhileLocked) die('日志在 DSH 占用期间被修改')
if (!report.checks.resultAbsentWhileLocked) die('helper 在日志仍被占用时写了 result')

// ---------- 释放锁（进程退出 = 真实 DSH 退出） ----------
const releaseAt = Date.now()
try { execFileSync('taskkill', ['/PID', String(ready), '/F', '/T'], { windowsHide: true }) } catch { /* 已退出 */ }
const done = await waitFor(() => {
  if (!fs.existsSync(report.steps.enqueue.result_path)) return null
  try { const value = JSON.parse(fs.readFileSync(report.steps.enqueue.result_path, 'utf8')); return value?.finished_at ? value : null } catch { return null }
}, 120000)
if (!done) die('helper 未在 120s 内完成')
const elapsed = Date.now() - releaseAt
report.steps.result = done.value
report.steps.releaseToDoneMs = elapsed
report.checks.completedWithin2s = elapsed <= 2000
log(`done in ${elapsed}ms: ${JSON.stringify(done.value.counts || done.value)}`)

// ---------- 独立复核 ----------
const finalRaw = fs.readFileSync(logFile)
const finalDecoded = decodeFrames(finalRaw)
const finalLines = finalDecoded.text.split('\n').filter(line => line.trim())
const finalCatalog = finalLines.map(line => { try { return JSON.parse(line) } catch { return null } })
  .filter(event => event?.type === 'subagent/catalog')
const finalCatalogIds = finalCatalog.map(event => String(event.data?.childId || ''))
const expected = planRewrite(linesIn, purgeIds, keepFull)
report.checks.finalBadFrames = finalDecoded.bad
report.checks.finalEvents = finalLines.length
report.checks.finalCatalog = finalCatalog.length
report.checks.removedGone = purgeIds.every(id => !finalCatalogIds.includes(id))
report.checks.keepPresent = keepFull.every(id => finalCatalogIds.includes(id))
report.checks.nonCatalogByteIdentical = crypto.createHash('sha256').update(expected.kept.join('\n')).digest('hex') === done.value.kept_events_sha256
report.checks.eventDelta = finalLines.length - linesIn.length
report.checks.dirsMoved = (done.value.dirs_moved || []).length
report.checks.projcacheMoved = (done.value.projcache_moved || []).length
report.checks.backupLogExists = Boolean(done.value.backup_log && fs.existsSync(done.value.backup_log))
report.checks.backupLogBytes = done.value.backup_log && fs.existsSync(done.value.backup_log) ? fs.statSync(done.value.backup_log).size : 0

// ---------- 断言 ----------
const problems = []
if (!report.checks.helperAliveAfterParentExit) problems.push('helper 父进程退出后不存活')
if (!report.checks.logUnchangedWhileLocked) problems.push('占用期间日志被改')
if (!report.checks.resultAbsentWhileLocked) problems.push('占用期间写了 result')
if (!report.checks.removedGone) problems.push('命中 id 未删净')
if (!report.checks.keepPresent) problems.push('keep id 丢失')
if (report.checks.finalBadFrames !== 0) problems.push('最终文件有坏帧')
if (report.checks.eventDelta !== -27) problems.push(`事件数变化 ${report.checks.eventDelta} != -27`)
if (report.checks.finalCatalog !== 4) problems.push(`最终 catalog ${report.checks.finalCatalog} != 4`)
if (!report.checks.nonCatalogByteIdentical) problems.push('非 catalog 内容哈希不一致')
if (report.checks.dirsMoved !== 27) problems.push(`移动目录 ${report.checks.dirsMoved} != 27`)
if (report.checks.projcacheMoved !== 27) problems.push(`移动 projcache ${report.checks.projcacheMoved} != 27`)
if (!report.checks.backupLogExists) problems.push('备份日志不存在')
if (problems.length) { report.problems = problems; log(JSON.stringify(report, null, 2)); die(problems.join('; ')) }

report.ok = true
fs.writeFileSync(path.join(work, 'report.json'), JSON.stringify(report, null, 2))
log('E2E_RESULT ' + JSON.stringify(report))
process.exit(0)
