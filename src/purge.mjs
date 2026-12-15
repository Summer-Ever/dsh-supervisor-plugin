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

/** 父会话 id → 父会话日志绝对路径（找不到返回 null）。归档后清理面板行时使用。 */
export function resolveParentLog(home, parentId) {
  if (!parentId) return null
  return findSessionLog(home, String(parentId))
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

/** 路径是否位于 root 之下（含 root 本身）；用 path.relative 判定，兼容 Windows 盘符大小写/分隔符。 */
export function isInside(root, candidate) {
  const base = path.resolve(String(root))
  const target = path.resolve(String(candidate))
  const rel = path.relative(base, target)
  if (rel === '') return true
  if (path.isAbsolute(rel)) return false
  return !rel.startsWith('..') && rel !== '..'
}

/** 越界即抛错，错误文案带出越界路径、所属 home 与字段名。 */
export function assertInsideHome(home, candidate, field = 'path') {
  if (!candidate) return null
  if (!isInside(home, candidate)) {
    throw new Error(`${field} 越界：${path.resolve(String(candidate))} 不在 DSH_HOME（${path.resolve(String(home))}）之内，已拒绝`)
  }
  return path.resolve(String(candidate))
}

function cleanIdList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(item => String(item).trim()).filter(Boolean))]
}

/** 把 v1/v2 队列统一读成 target 数组（删 storage 默认 true）。 */
function queueTargetsOf(queue) {
  if (!queue || typeof queue !== 'object') return []
  if (Array.isArray(queue.targets) && queue.targets.length) {
    return queue.targets
      .filter(target => target && target.log)
      .map(target => ({
        log: path.resolve(String(target.log)),
        ids: cleanIdList(target.ids),
        keep: cleanIdList(target.keep),
        deleteStorage: target.delete_storage !== false,
      }))
  }
  if (!queue.log) return []
  return [{
    log: path.resolve(String(queue.log)),
    ids: cleanIdList(queue.ids),
    keep: cleanIdList(queue.keep),
    deleteStorage: queue.delete_storage !== false,
  }]
}

/** 入参 targets 归一化；没有 targets 时保持原单目标输入（ids/keep/logPath）。 */
function inputTargetsOf(input) {
  if (Array.isArray(input.targets) && input.targets.length) {
    return input.targets.map(target => ({
      log: target?.log ? path.resolve(String(target.log)) : null,
      ids: cleanIdList(target?.ids),
      keep: cleanIdList(target?.keep),
      deleteStorage: target?.deleteStorage !== false,
    }))
  }
  return [{
    log: input.logPath ? path.resolve(input.logPath) : null,
    ids: cleanIdList(input.ids),
    keep: cleanIdList(input.keep),
    deleteStorage: input.deleteStorage !== false,
  }]
}

/** 同一 log 的 target 合并 ids/keep；deleteStorage 只要有一个 true 就删存储。 */
function mergeTargets(previousTargets, incomingTargets, reuseHelper) {
  const merged = incomingTargets.map(target => ({ ...target }))
  if (!reuseHelper) return merged
  for (const previous of previousTargets) {
    const same = merged.find(target => target.log === previous.log)
    if (same) {
      same.ids = [...new Set([...previous.ids, ...same.ids])]
      same.keep = [...new Set([...previous.keep, ...same.keep])]
      same.deleteStorage = same.deleteStorage || previous.deleteStorage
    } else {
      merged.push({ ...previous })
    }
  }
  return merged
}

/**
 * 把清理任务写入队列并启动 detached helper（所有目标复用同一个 helper）。
 *
 * 单目标向后兼容：{ ids, keep, logPath | sessionId, deleteStorage }。
 * 多目标：{ targets: [{ log, ids, keep, deleteStorage }] }（归档清理父日志时使用）。
 *
 * @param {{ids?: string[], keep?: string[], applyNow?: boolean, sessionId?: string, dshHome?: string,
 *          logPath?: string|null, deleteStorage?: boolean,
 *          targets?: Array<{log: string, ids: string[], keep?: string[], deleteStorage?: boolean}>,
 *          dshPid?: number|null, spawnImpl?: Function, nodeBinary?: string}} input
 */
export function enqueuePurge(input = {}) {
  const {
    ids = [], keep = [], applyNow = false, sessionId = '',
    dshHome = dshHomeDir(), logPath = null, dshPid, spawnImpl = spawn, nodeBinary,
  } = input
  const home = path.resolve(dshHome)
  const singleMode = !(Array.isArray(input.targets) && input.targets.length)
  const cleanIds = cleanIdList(ids)
  const cleanKeep = cleanIdList(keep)
  if (singleMode && !cleanIds.length) throw new Error('ids 不能为空')
  if (singleMode && !cleanIds.filter(id => !cleanKeep.includes(id)).length) {
    throw new Error('ids 全部在 keep 中，没有可清理的 id')
  }

  const incoming = inputTargetsOf({ ...input, ids: cleanIds, keep: cleanKeep, logPath, deleteStorage: input.deleteStorage })
  if (singleMode && !incoming[0].log) {
    const log = findSessionLog(home, sessionId)
    if (!log) {
      throw new Error(`找不到当前会话日志${sessionId ? `（session ${sessionId}）` : ''}；可用 DSH_HOME 指向测试目录或检查 sessions 目录`)
    }
    incoming[0].log = log
  }
  for (const target of incoming) {
    if (!target.log) throw new Error('target.log 不能为空')
    // 路径限定：logPath / targets[].log 必须落在 DSH_HOME 之内，否则 helper 可被用来重写任意文件。
    assertInsideHome(home, target.log, 'logPath')
    if (!fs.existsSync(target.log)) {
      throw new Error(`找不到会话日志：${target.log}${sessionId ? `（session ${sessionId}）` : ''}；可用 DSH_HOME 指向测试目录或检查 sessions 目录`)
    }
  }

  const resolved = dshPid === undefined
    ? resolveDshPid()
    : { pid: Number.isInteger(dshPid) && dshPid > 0 ? dshPid : null, source: dshPid ? 'explicit' : 'none' }

  const queuePath = queueFileFor(home)
  const resultPath = path.join(home, RESULT_FILENAME)

  // 已有 helper 仍在等待时：合并同一 log 的 ids/keep、追加新 log，并复用同一个 helper，
  // 避免两个 helper 并发重写同一批日志。
  let previous = null
  try { previous = JSON.parse(fs.readFileSync(queuePath, 'utf8')) } catch { /* 无旧队列 */ }
  let reuseHelperPid = null
  if (previous && Number.isInteger(previous.helper_pid) && previous.helper_pid > 0) {
    let resultFresh = false
    try {
      const done = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      resultFresh = String(done?.created_at || '') === String(previous.created_at || '') && done?.ok !== false
    } catch { /* 无结果文件 */ }
    if (!resultFresh && processAlive(previous.helper_pid)) reuseHelperPid = previous.helper_pid
  }

  const merged = mergeTargets(queueTargetsOf(previous), incoming, Boolean(reuseHelperPid))
  // 旧队列里的 target 也要再过一次限定，防止历史越界队列被复用 helper 带着执行。
  for (const target of merged) {
    assertInsideHome(home, target.log, 'queue.targets[].log')
    target.ids = target.ids.filter(id => !target.keep.includes(id))
  }
  const runnable = merged.filter(target => target.ids.length)
  if (!runnable.length) throw new Error('ids 全部在 keep 中，没有可清理的 id')

  const queueTargets = runnable.map(target => ({
    log: target.log,
    ids: target.ids,
    keep: target.keep,
    delete_storage: target.deleteStorage,
  }))
  const first = queueTargets[0]
  const queue = {
    version: 2,
    created_at: (reuseHelperPid && previous?.created_at) ? previous.created_at : new Date().toISOString(),
    dsh_home: home,
    targets: queueTargets,
    // 首个 target 的兼容副本：v1 读取方/旧 helper/结果摘要仍能拿到 log/ids/keep。
    log: first.log,
    ids: first.ids,
    keep: first.keep,
    delete_storage: first.delete_storage,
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

  const allIds = [...new Set(queueTargets.flatMap(target => target.ids))]
  const allKeep = [...new Set(queueTargets.flatMap(target => target.keep))]
  return {
    ok: true,
    queued: allIds.length,
    ids: allIds,
    keep: allKeep,
    log: singleMode ? first.log : null,
    logs: queueTargets.map(target => target.log),
    targets: queueTargets.map(target => ({
      log: target.log,
      ids: target.ids,
      keep: target.keep,
      delete_storage: target.delete_storage,
    })),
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
