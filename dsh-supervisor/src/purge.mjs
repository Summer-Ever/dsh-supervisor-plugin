// supervisor_purge 的排队与 detached helper 启动逻辑。
// 只写队列文件 + spawn 一个独立进程；真正的日志重写由 lib/session-purge.mjs 在 DSH 退出后完成。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = path.resolve(SRC_DIR, '..')
export const QUEUE_FILENAME = 'supervisor-purge-queue.json'
export const RESULT_FILENAME = 'supervisor-purge-last-result.json'

export function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function queueFileFor(home = dshHomeDir()) {
  return path.join(path.resolve(home), QUEUE_FILENAME)
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/** 某 pid 是否仍存在（tasklist 为主，kill(0) 兜底）。 */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return out.split(/\r?\n/).some(line => line.includes(`"${pid}"`))
  } catch {
    try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
  }
}

/** 用 tasklist 取某个 pid 的 image name；取不到返回 ''。 */
export function imageNameOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    for (const line of out.split(/\r?\n/)) {
      const match = line.match(/^"([^"]+)","(\d+)"/)
      if (match && Number(match[2]) === Number(pid)) return match[1]
    }
  } catch { /* 忽略 */ }
  return ''
}

/**
 * 解析当前 DSH 宿主进程 pid：优先环境变量，其次自身/父进程的 image name。
 * 桌面版 DSH 的插件宿主是 "DeepSeek Harness.exe"（dsh-desktop-host），因此能直接命中。
 * 拿不到时返回 pid=null，helper 退化为「连续 3 次独占打开 + size 不变」。
 */
export function resolveDshPid({ selfPid = process.pid, parentPid = process.ppid } = {}) {
  const envPid = Number(process.env.DSH_PURGE_DSH_PID || 0)
  if (Number.isInteger(envPid) && envPid > 0) return { pid: envPid, source: 'env' }
  for (const [candidate, source] of [[selfPid, 'self'], [parentPid, 'parent']]) {
    if (/^DeepSeek Harness\.exe$/i.test(imageNameOf(candidate))) return { pid: candidate, source }
  }
  return { pid: null, source: 'unknown' }
}

/** 找当前会话的日志：sessions/<ws>/<sessionId|session-<id>>/session.v4.jsonl.zstd。 */
export function findSessionLog(home, sessionId = '') {
  const root = path.join(path.resolve(home), 'sessions')
  if (!fs.existsSync(root)) return null
  const names = sessionId ? [String(sessionId), `session-${sessionId}`] : []
  const found = []
  for (const ws of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue
    for (const name of names) {
      const file = path.join(root, ws.name, name, 'session.v4.jsonl.zstd')
      if (fs.existsSync(file)) found.push(file)
    }
  }
  if (!found.length) return null
  found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  return found[0]
}

/** 选一个可用的 node 可执行文件（DSH_NODE → 打包 runtime → PATH → 自身若是 node）。 */
export function resolveNodeBinary() {
  const explicit = [process.env.DSH_NODE, process.env.npm_node_execpath].filter(Boolean)
  for (const candidate of explicit) if (fs.existsSync(candidate)) return candidate
  const resources = process.resourcesPath || ''
  if (resources) {
    const bundled = path.join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe')
    if (fs.existsSync(bundled)) return bundled
  }
  try {
    const out = execFileSync('where', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const first = out.split(/\r?\n/).map(line => line.trim()).find(Boolean)
    if (first && fs.existsSync(first)) return first
  } catch { /* 忽略 */ }
  if (/node(\.exe)?$/i.test(process.execPath)) return process.execPath
  throw new Error('找不到 node 可执行文件：请设置环境变量 DSH_NODE')
}

/**
 * 把清理任务写入队列并启动 detached helper。
 * @param {{ids?: string[], keep?: string[], applyNow?: boolean, sessionId?: string, dshHome?: string,
 *          logPath?: string|null, dshPid?: number|null, spawnImpl?: Function, nodeBinary?: string}} input
 */
export function enqueuePurge(input = {}) {
  const {
    ids = [], keep = [], applyNow = false, sessionId = '',
    dshHome = dshHomeDir(), logPath = null, dshPid, spawnImpl = spawn, nodeBinary,
  } = input
  const home = path.resolve(dshHome)
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map(value => String(value).trim()).filter(Boolean))]
  const cleanKeep = [...new Set((Array.isArray(keep) ? keep : []).map(value => String(value).trim()).filter(Boolean))]
  if (!cleanIds.length) throw new Error('ids 不能为空')
  const targets = cleanIds.filter(id => !cleanKeep.includes(id))
  if (!targets.length) throw new Error('ids 全部在 keep 中，没有可清理的 id')

  const log = logPath ? path.resolve(logPath) : findSessionLog(home, sessionId)
  if (!log || !fs.existsSync(log)) {
    throw new Error(`找不到当前会话日志${sessionId ? `（session ${sessionId}）` : ''}；可用 DSH_HOME 指向测试目录或检查 sessions 目录`)
  }

  const resolved = dshPid === undefined
    ? resolveDshPid()
    : { pid: Number.isInteger(dshPid) && dshPid > 0 ? dshPid : null, source: dshPid ? 'explicit' : 'none' }

  const queuePath = queueFileFor(home)
  const resultPath = path.join(home, RESULT_FILENAME)

  // 已有 helper 仍在等待时：合并 ids/keep 并复用同一个 helper，避免两个 helper 并发重写日志。
  let previous = null
  try { previous = JSON.parse(fs.readFileSync(queuePath, 'utf8')) } catch { /* 无旧队列 */ }
  let reuseHelperPid = null
  if (previous && previous.log === log && Number.isInteger(previous.helper_pid) && previous.helper_pid > 0) {
    let resultFresh = false
    try {
      const done = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      resultFresh = String(done?.created_at || '') === String(previous.created_at || '') && done?.ok !== false
    } catch { /* 无结果文件 */ }
    if (!resultFresh && processAlive(previous.helper_pid)) {
      cleanIds.unshift(...(Array.isArray(previous.ids) ? previous.ids : []))
      cleanKeep.unshift(...(Array.isArray(previous.keep) ? previous.keep : []))
      reuseHelperPid = previous.helper_pid
    }
  }
  const mergedIds = [...new Set(cleanIds)]
  const mergedKeep = [...new Set(cleanKeep)]
  const targets2 = mergedIds.filter(id => !mergedKeep.includes(id))
  if (!targets2.length) throw new Error('ids 全部在 keep 中，没有可清理的 id')

  const queue = {
    version: 1,
    created_at: (reuseHelperPid && previous?.created_at) ? previous.created_at : new Date().toISOString(),
    dsh_home: home,
    log,
    ids: targets2,
    keep: mergedKeep,
    dsh_pid: resolved.pid || null,
    apply_now: !!applyNow,
    result_path: resultPath,
    helper_pid: reuseHelperPid || null,
  }
  writeJsonAtomic(queuePath, queue)

  let helperPid = reuseHelperPid
  if (!helperPid) {
    const helper = path.join(PLUGIN_ROOT, 'lib', 'session-purge.mjs')
    if (!fs.existsSync(helper)) throw new Error(`helper 不存在：${helper}`)
    const node = nodeBinary || resolveNodeBinary()
    const child = spawnImpl(node, [helper, queuePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: home,
      env: { ...process.env, DSH_HOME: home },
    })
    child.unref()
    helperPid = child.pid ?? null
    if (helperPid) writeJsonAtomic(queuePath, { ...queue, helper_pid: helperPid })
  }

  return {
    ok: true,
    queued: targets2.length,
    ids: targets2,
    keep: mergedKeep,
    log,
    queue_path: queuePath,
    result_path: resultPath,
    helper_pid: helperPid,
    reused_helper: Boolean(reuseHelperPid),
    apply_now: !!applyNow,
    dsh_pid: resolved.pid || null,
    pid_source: resolved.source,
    mode: resolved.pid ? 'wait-dsh-exit' : 'wait-stable-lock',
  }
}
