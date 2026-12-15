// 批量归档子代理会话（方案 A）。
//
// DSH 没有删除会话的 API；本模块只做「归档」：把会话 id 写进
// ctx.workspaceRegistry 的 registry-global archive set（archiveSession / unarchiveSession）。
// 归档本身不删日志、不删父日志里的 subagent/catalog 事件，所以这里不会让面板行减少；
// index.js 会在归档成功后把「父会话日志 + 子 id」交给 supervisor_purge 队列，
// 由后台 helper 在 DSH 正常退出后重写父日志（删除对应 catalog 事件）来真正移除面板行。
//
// 安全边界（任何参数都不能绕过）：
//   1. running（catalog activity === 'running'、或 Agent 注册表里有它、或 Session store 里有它）→ 绝不归档
//   2. root（lead）自己、当前调用会话、当前会话的全部祖先 → 绝不归档
//   3. 硬编码保护名单（当前主管会话 + 正在跑的 flutter-kit）+ 环境变量补充名单 → 绝不归档
//   4. 子树里还有 running 后代的节点 → 绝不归档
//   5. 已经归档过的 → 跳过（archiveSession 本身幂等，这里只是不重复写备份）
//   6. 默认 dry_run=true；真归档必须显式 dry_run:false，且必须先写备份，备份失败即中止
//   7. 单个会话归档失败不中断整批，记入 failed 后继续

import { mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 硬编码保护名单：任何调用、任何参数都不得归档这些会话。 */
export const PROTECTED_SESSION_IDS = [
  'session-3f9bfb92-939d-4233-a8c5-294cca917633',
  '409ec235-403e-4473-9f7f-ad54e077cdca',
]

/** 备份目录：%USERPROFILE%\.dsh\backups（可用 SUPERVISOR_BACKUP_DIR 覆盖）。 */
export function backupRoot() {
  return process.env.SUPERVISOR_BACKUP_DIR
    ? path.resolve(process.env.SUPERVISOR_BACKUP_DIR)
    : path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'backups')
}

/** 备份文件名前缀；保留策略只动本前缀的文件，不碰同目录下 purge-* / 其它备份。 */
const BACKUP_PREFIX = 'supervisor-archive-'
/** 备份保留上限：20 个。理由：文件名按 ISO 时间排序，20 次归档足以回滚近期批次，单文件只含会话元数据（数百 KB）。 */
export const MAX_ARCHIVE_BACKUPS = 20

/** 超过 MAX_ARCHIVE_BACKUPS 时删除最旧的 supervisor-archive-* 备份；先删再写，任何错误都不影响本次归档。 */
export function pruneBackups({ dir = backupRoot(), max = MAX_ARCHIVE_BACKUPS } = {}) {
  let removed = 0
  try {
    const files = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith(BACKUP_PREFIX) && entry.name.endsWith('.json'))
      .map(entry => entry.name)
      .sort()
    // 先把要写的这一个也算进去：预留 1 个名额，写完总数不超过 max。
    const excess = files.length - (max - 1)
    for (const name of files.slice(0, Math.max(0, excess))) {
      unlinkSync(path.join(dir, name))
      removed += 1
    }
  } catch { /* 目录不存在或无权限：保留策略是尽力而为 */ }
  return removed
}

export function backupFileName(at = Date.now()) {
  return `${BACKUP_PREFIX}${new Date(at).toISOString().replace(/[:.]/g, '-')}.json`
}

/**
 * 名字过滤器。含正则元字符时按正则解释，否则按「名字前缀」解释。
 * 匹配对象是 list_agents 里的完整路径名（如 `evict-empirical/probe-001`）。
 */
export function compileNamePattern(pattern) {
  if (pattern === undefined || pattern === null || pattern === '') return () => true
  const raw = String(pattern)
  if (raw.length > 200) throw new Error('name_pattern 最长 200 字符')
  if (/[\\^$.*+?()[\]{}|]/.test(raw)) {
    let re
    try {
      re = new RegExp(raw)
    } catch (error) {
      throw new Error(`name_pattern 不是合法正则：${error.message}`)
    }
    return name => re.test(String(name || ''))
  }
  return name => String(name || '').startsWith(raw)
}

/**
 * 纯函数：把 listDescendants 的行 + 守卫信息收敛成归档计划。
 *
 * @param {Array} rows  归一化行：{ id, name, label, activity, kind, mode, parentId, depth }
 * @param {object} opts { rootId, callerId, protectedIds, archivedIds, liveIds, namePattern, onlyInactive, limit }
 * @returns 计划与逐类跳过计数。
 */
export function planArchive(rows, opts) {
  const {
    rootId = '',
    callerId = '',
    protectedIds = [],
    archivedIds = [],
    liveIds = [],
    namePattern = undefined,
    onlyInactive = true,
    limit = undefined,
  } = opts || {}

  const list = Array.isArray(rows) ? rows : []
  const live = new Set([...liveIds, ...protectedIds].map(String))
  const archived = new Set(archivedIds.map(String))
  const protectedSet = new Set(protectedIds.map(String))
  const matches = compileNamePattern(namePattern)

  // 父指针表：从当前会话向上回溯出全部祖先（含 root），它们一律不可归档。
  const parentOf = new Map()
  for (const row of list) if (row?.id && row?.parentId) parentOf.set(String(row.id), String(row.parentId))
  const ancestors = new Set()
  for (let at = String(callerId || ''); at && !ancestors.has(at); at = parentOf.get(at)) {
    ancestors.add(at)
    if (at === String(rootId)) break
  }
  if (rootId) ancestors.add(String(rootId))
  if (callerId) ancestors.add(String(callerId))

  // 子树里有 running 后代的节点：归档会挡住它的唤醒门，不能动。
  const childrenOf = new Map()
  for (const row of list) {
    const parent = String(row?.parentId || '')
    if (!parent || !row?.id) continue
    if (!childrenOf.has(parent)) childrenOf.set(parent, [])
    childrenOf.get(parent).push(String(row.id))
  }
  const isRunningRow = row =>
    String(row?.activity || '') === 'running' || live.has(String(row?.id))
  const runningIds = new Set(list.filter(isRunningRow).map(row => String(row.id)))
  const subtreeHasRunning = (id, seen = new Set()) => {
    if (seen.has(id)) return false
    seen.add(id)
    for (const child of childrenOf.get(id) || []) {
      if (runningIds.has(child) || subtreeHasRunning(child, seen)) return true
    }
    return false
  }

  const plan = {
    scanned: list.length,
    eligible: [],
    skipped_running: 0,
    skipped_root: 0,
    skipped_protected: 0,
    skipped_archived: 0,
    skipped_active_subtree: 0,
    skipped_name: 0,
    skipped_limit: 0,
    skipped_other: 0,
  }

  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : Infinity
  const seen = new Set()

  for (const row of list) {
    const id = String(row?.id || '')
    if (!id || seen.has(id)) continue
    seen.add(id)

    if (id === String(rootId) || ancestors.has(id)) { plan.skipped_root++; continue }
    if (protectedSet.has(id)) { plan.skipped_protected++; continue }
    if (runningIds.has(id)) { plan.skipped_running++; continue }
    if (archived.has(id)) { plan.skipped_archived++; continue }
    if (subtreeHasRunning(id)) { plan.skipped_active_subtree++; continue }

    // only_inactive=true 时只要 catalog 明确报告 inactive 的行；
    // =false 时额外允许 diagnostic 行（activity 未知）进入候选——但 running 守卫依然生效。
    const activity = String(row?.activity || '')
    if (onlyInactive !== false && activity !== 'inactive') { plan.skipped_other++; continue }
    if (activity === 'running') { plan.skipped_running++; continue }

    const name = String(row?.path ?? row?.name ?? id)
    if (!matches(name)) { plan.skipped_name++; continue }

    if (plan.eligible.length >= max) { plan.skipped_limit++; continue }
    plan.eligible.push({
      id,
      name,
      description: row?.label ?? null,
      status: activity || 'unknown',
      mode: row?.mode ?? null,
      kind: row?.kind ?? null,
      parent_id: row?.parentId ?? null,
      depth: row?.depth ?? null,
      created_at: row?.createdAt ?? null,
    })
  }

  plan.eligible_count = plan.eligible.length
  return plan
}

/** 原子写备份并回读校验；任何一步失败都抛错，调用方必须中止整批归档。 */
export function writeBackup(payload, at = Date.now()) {
  const dir = backupRoot()
  const file = path.join(dir, backupFileName(at))
  mkdirSync(dir, { recursive: true })
  pruneBackups()
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const text = JSON.stringify(payload, null, 2)
  writeFileSync(tmp, text)
  renameSync(tmp, file)
  const back = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(back?.sessions) || back.sessions.length !== payload.sessions.length) {
    throw new Error(`备份回读校验失败：${file}`)
  }
  return file
}

/**
 * 执行计划：dry_run 时不写任何东西；真归档时先备份，再逐个归档，
 * 每个会话归档前重新做一次 running 复核（TOCTOU），单个失败不中断整批。
 *
 * @param {object} args { plan, dryRun, supervisor, rootId, archiveOne, stillRunning, at }
 */
export async function runArchive({ plan, dryRun = true, supervisor = '', rootId = '', archiveOne, stillRunning, at = Date.now() }) {
  const result = {
    scanned: plan.scanned,
    eligible: plan.eligible.length,
    archived: [],
    skipped_running: plan.skipped_running,
    skipped_root: plan.skipped_root,
    skipped_protected: plan.skipped_protected,
    skipped_archived: plan.skipped_archived,
    skipped_active_subtree: plan.skipped_active_subtree,
    skipped_name: plan.skipped_name,
    skipped_limit: plan.skipped_limit,
    skipped_other: plan.skipped_other,
    failed: [],
    dry_run: dryRun !== false,
    backup_path: null,
  }

  if (result.dry_run) return result
  if (typeof archiveOne !== 'function') throw new Error('缺少 archiveOne（workspaceRegistry.archiveSession 不可用）')

  // 备份失败即中止：一个会话都不归档。
  result.backup_path = writeBackup({
    tool: 'supervisor_archive',
    created_at: new Date(at).toISOString(),
    supervisor,
    root: rootId,
    sessions: plan.eligible,
  }, at)

  for (const row of plan.eligible) {
    try {
      // 归档前再复核一次：扫描到执行之间子代理可能重新跑起来。
      if (typeof stillRunning === 'function' && await stillRunning(row.id)) {
        result.skipped_running++
        result.eligible--
        continue
      }
      await archiveOne(row.id)
      result.archived.push({ id: row.id, name: row.name, parentId: row.parent_id ?? null })
    } catch (error) {
      result.failed.push({ id: row.id, name: row.name, reason: String(error?.message || error).slice(0, 500) })
    }
  }
  return result
}

/**
 * 从 listDescendants 的行里补 createdAt（best-effort）。
 * observe 失败（会话不存在/日志损坏）时该行 createdAt 记为 null，绝不影响归档判定。
 */
export async function withCreatedAt(ctx, rows) {
  const query = typeof ctx?.get === 'function' ? ctx.get('sessionQuery') : ctx?.sessionQuery
  if (!query || typeof query.observeSession !== 'function') return rows
  const out = []
  for (const row of rows) {
    let createdAt = row?.createdAt ?? null
    if (createdAt == null && row?.id) {
      let observation
      try {
        observation = await query.observeSession(row.id, { projectionMode: 'none' })
        const header = observation?.header
        if (header?.createdAt != null) createdAt = Number(header.createdAt) || String(header.createdAt)
      } catch {
        createdAt = null
      } finally {
        try { observation?.[Symbol.dispose]?.() } catch { /* 释放失败不影响结果 */ }
      }
    }
    out.push({ ...row, createdAt })
  }
  return out
}
