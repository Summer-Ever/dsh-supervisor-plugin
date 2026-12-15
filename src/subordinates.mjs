// Subordinate registry: one JSON per dispatched child session.
// Written by the supervisor at dispatch time, closed when the child actually reports.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { SUBORDINATES_DIR, readJsonCached, writeJson, removeJson, safeId, appendReport } from './store.mjs'

const DEFAULT_REPORT_TIMEOUT = 30 * 60 * 1000
const DEFAULT_FORCE_COOLDOWN = 10 * 60 * 1000
const TTL_MS = 24 * 60 * 60 * 1000

export function reportTimeoutMs() {
  const n = Number(process.env.SUPERVISOR_REPORT_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_REPORT_TIMEOUT
}

export function forceCooldownMs() {
  const n = Number(process.env.SUPERVISOR_FORCE_COOLDOWN_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_FORCE_COOLDOWN
}

export function subordinateFile(sessionId) {
  return path.join(SUBORDINATES_DIR(), `${safeId(sessionId)}.json`)
}

export function loadSubordinate(sessionId) {
  const entry = readJsonCached(subordinateFile(sessionId), null)
  if (!entry || typeof entry !== 'object') return null
  if (entry.closedAt) return null
  if (Date.now() - Number(entry.dispatchedAt || 0) > TTL_MS) return null
  return entry
}

export function loadSubordinateRaw(sessionId) {
  const entry = readJsonCached(subordinateFile(sessionId), null)
  return entry && typeof entry === 'object' ? entry : null
}

export function registerSubordinate({
  sessionId,
  supervisor,
  supervisorLabel,
  title,
  task = '',
  provider = '',
  model = '',
  cwd = '',
  dispatchedAt = Date.now(),
  ownerInstance = '',
}) {
  const entry = {
    sessionId: String(sessionId),
    supervisor: String(supervisor),
    supervisorLabel: supervisorLabel || '',
    title: title || '',
    task: String(task || ''),
    cwd: String(cwd || ''),
    provider: String(provider || ''),
    model: String(model || ''),
    status: 'starting',
    stopReason: '',
    resultSummary: '',
    dispatchedAt: Number(dispatchedAt),
    lastReportAt: 0,
    lastForcedAt: 0,
    completedAt: 0,
    callbackAt: 0,
    callbackPending: false,
    closedAt: 0,
    reports: 0,
    // 创建它的插件运行时实例。重启恢复据此区分“本实例新建”与“上一进程遗留”，避免重复接管。
    ownerInstance: String(ownerInstance || ''),
  }
  writeJson(subordinateFile(sessionId), entry)
  return entry
}

/**
 * 合并更新一条下属记录；即使记录已关闭也允许写入（用于完成回调后补记投递状态）。
 * @param {string} sessionId
 * @param {Record<string, unknown>} patch
 * @returns {Record<string, unknown> | null}
 */
export function updateSubordinate(sessionId, patch = {}) {
  const entry = loadSubordinateRaw(sessionId)
  if (!entry) return null
  const next = { ...entry, ...patch, updatedAt: Date.now() }
  writeJson(subordinateFile(sessionId), next)
  return next
}

export function markReported(sessionId, patch = {}) {
  const entry = loadSubordinateRaw(sessionId)
  if (!entry) return null
  const next = {
    ...entry,
    ...patch,
    lastReportAt: Date.now(),
    reports: Number(entry.reports || 0) + 1,
  }
  writeJson(subordinateFile(sessionId), next)
  appendReport({
    kind: 'subordinate-report',
    sessionId: next.sessionId,
    supervisor: next.supervisor,
    outcome: patch.outcome || '',
    summary: patch.summary || '',
  })
  return next
}

export function closeSubordinate(sessionId, reason = 'reported') {
  const entry = loadSubordinateRaw(sessionId)
  if (!entry) return null
  const next = { ...entry, closedAt: Date.now(), closeReason: reason }
  writeJson(subordinateFile(sessionId), next)
  return next
}

export function markForced(sessionId) {
  const entry = loadSubordinateRaw(sessionId)
  if (!entry) return null
  const next = { ...entry, lastForcedAt: Date.now(), forced: Number(entry.forced || 0) + 1 }
  writeJson(subordinateFile(sessionId), next)
  return next
}

export function canForceReport(entry, now = Date.now()) {
  return now - Number(entry?.lastForcedAt || 0) >= forceCooldownMs()
}

export function listSubordinates() {
  try {
    return readdirSync(SUBORDINATES_DIR())
      .filter(f => f.endsWith('.json'))
      .map(f => readJsonCached(path.join(SUBORDINATES_DIR(), f), null))
      .filter(Boolean)
  } catch {
    return []
  }
}

/**
 * Pending dispatches for one supervisor: only records that are still open (`closedAt` 为空).
 *
 * 已关闭记录一律不算待办——这是修复「pending 永久堆积」的关键：一次投递失败曾让记录带着
 * `callbackPending: true` 永久留在待办里，watchdog 因此反复开检查单。终态回调的投递失败现在由
 * finalizeChild 收口成 `callbackPending: false` + `callbackFailed/callbackError`；需要追查时用
 * `supervisor_status({ child_id })` 或 `include_closed: true` 查看记录，而不是让历史记录堆进 pending。
 */
export function pendingFor(supervisorId) {
  const id = String(supervisorId)
  return listSubordinates()
    .filter(e => e.supervisor === id && !e.closedAt)
    .map(e => ({ subordinate: e.sessionId, title: e.title || '', at: Number(e.dispatchedAt) || 0 }))
}

/** 删除一条下属记录文件（用于保留期清理）；仅由 supervisor_cleanup 在归属校验后调用。 */
export function deleteSubordinateRecord(sessionId) {
  const file = subordinateFile(sessionId)
  if (!existsSync(file)) return false
  removeJson(file)
  return true
}

/** Close records whose supervisor went away long ago so the registry cannot grow forever. */
export function pruneSubordinates(now = Date.now()) {
  let n = 0
  for (const e of listSubordinates()) {
    if (!e.closedAt && now - Number(e.dispatchedAt || 0) > TTL_MS) {
      writeJson(subordinateFile(e.sessionId), { ...e, closedAt: now, closeReason: 'ttl' })
      n += 1
    }
  }
  return n
}

import { checkpoint, excerpt } from './focus.mjs'

export function renderSubordinateContract({ sessionId, entry, budget, now = Date.now() }) {
  const waited = Math.max(0, Math.floor((now - Number(entry.lastReportAt || entry.dispatchedAt || now)) / 60000))
  const out = ['<supervisor-subordinate>']
  out.push(`你是主管会话 ${entry.supervisor}${entry.supervisorLabel ? `（${entry.supervisorLabel}）` : ''} 派发的执行会话（下属）。`)
  out.push(`你的会话 ID：${sessionId}`)
  if (entry.status) out.push(`当前状态：${entry.status}`)
  if (entry.task) {
    out.push('')
    out.push('## 任务')
    out.push(excerpt(entry.task, 1600))
  }
  out.push('')
  out.push(checkpoint(entry, budget, now))
  out.push('## 汇报契约')
  out.push('1. 至少每 30 分钟向主管汇报一次进度，用 supervisor_report 工具（outcome = running / resumed / stalled / done / blocked / need-approval）。')
  out.push('2. 完成、失败、受阻、需要授权或需要提问时，立即汇报，不要等轮末。')
  out.push('3. 若超过 30 分钟没有汇报，轮末会被拦下并要求先汇报；done 汇报后本次派发登记即关闭，不再拦截。')
  if (waited >= 30) {
    out.push('')
    out.push(`⚠ 距派发或上次汇报已过 ${waited} 分钟，请立即汇报一次当前进度。`)
  }
  out.push('</supervisor-subordinate>')
  return out.join('\n')
}

export function renderReportCommand({ sessionId, entry, now = Date.now() }) {
  const waited = Math.max(0, Math.floor((now - Number(entry.lastReportAt || entry.dispatchedAt || now)) / 60000))
  return [
    '<supervisor-report-required>',
    `你是主管会话 ${entry.supervisor} 派发的执行会话（你的会话 ID：${sessionId}）。`,
    `距离上次汇报或派发已超过 30 分钟（已等待 ${waited} 分钟）。`,
    '请立刻调用 supervisor_report 汇报一次当前进度（outcome = running / resumed / stalled / done / blocked / need-approval）；完成、失败、受阻或需要授权也必须立即汇报，汇报完成后再结束本轮。',
    '</supervisor-report-required>',
  ].join('\n')
}
