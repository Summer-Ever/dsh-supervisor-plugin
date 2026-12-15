import { excerpt } from './focus.mjs'
import * as jobs from './subordinates.mjs'
import * as db from './store.mjs'

// Keep unresolved dispatch IDs across turns. Only the displayed page is bounded.
const cursors = new Map()
export function rememberJob(supervisor, id) {
  const cfg = db.loadSessionConfig(supervisor)
  const ids = Array.isArray(cfg.recentJobs) ? cfg.recentJobs : []
  db.saveSessionConfig({ ...cfg, recentJobs: [id, ...ids.filter(x => x !== id)] })
}

const compact = (s, n) => excerpt(s, n).replace(/[<>\r\n]/g, ' ')
// 可验收的结果状态：只要是「子代理已交回结果」的状态就能在账上结案。是否真的终止由 closedAt 判定，
// 不在此集合里的（starting/running/recovering/unknown）永远不可验收，避免在途提前结账。
export const REVIEWABLE_STATUSES = new Set(['done', 'blocked', 'stalled', 'need-approval', 'failed', 'aborted', 'canceled', 'recovered', 'evicted'])
export const reviewableStatus = status => REVIEWABLE_STATUSES.has(String(status || ''))
// 结果状态本身已算终态、不必要求 closedAt 的：重启恢复后的 recovered 由 runtime 落 closedAt，
// 其余开放状态（starting/running/recovering/unknown）一律要求 closedAt>0。
const isTerminated = row => {
  const closed = Number(row?.closedAt || 0) > 0
  if (!reviewableStatus(row?.status)) return false
  // 仍在等待外部输入的 blocked/need-approval/stalled 允许在 closedAt 之后结案；
  // 未落 closedAt 时不得验收（子代理可能还没走完汇报流程）。
  return closed
}
export function leadBrief(cfg) {
  if (!Array.isArray(cfg.recentJobs)) return ''
  const lines = []
  const rows = cfg.recentJobs.map(id => jobs.loadSubordinateRaw(id)).filter(r => r && r.supervisor === cfg.sessionId && r.review?.decision !== 'accepted' && r.status !== 'canceled')
  const replaced = new Set(rows.map(r => r.previousId).filter(Boolean))
  const pending = rows.filter(r => !replaced.has(r.sessionId)).reverse()
  const older = pending.slice(0, -1)
  const start = (cursors.get(cfg.sessionId) || 0) % (older.length || 1)
  if (older.length > 5) cursors.set(cfg.sessionId, start + 5 >= older.length ? 0 : start + 5)
  else cursors.delete(cfg.sessionId)
  for (const r of [...pending.slice(-1), ...older.slice(start, start + 5)]) {
    const id = r.sessionId
    const state = r.review?.decision === 'revise' ? '待补证' : reviewableStatus(r.status) ? '待验收' : r.status
    lines.push(`${id} ${state} ${compact(r.task, 65)}${r.acceptance ? ' | 验收 ' + compact(r.acceptance, 60) : ''}`)
  }
  const review = pending.filter(r => reviewableStatus(r.status) && !r.review).length
  return lines.length ? `近期派工索引（共 ${pending.length} 项，待验收 ${review} 项，最新一项置顶，其余轮显，本次 ${lines.length} 项。仅作记录，切换目标后忽略无关项）\n` + lines.join('\n') : ''
}

export function reviewJob(row, { decision, evidence }) {
  if (!row) throw Error('未找到该 child_id 的派发登记，或不属于当前主管会话')
  if (!isTerminated(row)) {
    if (!Number(row.closedAt || 0)) {
      throw Error(`子代理 ${row.sessionId} 尚未终止（当前状态 ${row.status || 'unknown'}），不能结账。请等待它汇报结束；确认已卡死可先 supervisor_cancel（或取消后按 canceled 验收）`)
    }
    throw Error(`子代理 ${row.sessionId} 当前状态 ${row.status || 'unknown'} 不是可验收的终态结果，请等待其汇报结束`)
  }
  if (!['accepted','revise'].includes(decision) || !evidence?.trim() || evidence.trim().length > 600) throw Error('需提供验收结论和 1–600 字证据或缺口')
  const review = { decision, evidence: evidence.trim(), at: Date.now() }
  jobs.updateSubordinate(row.sessionId, { review })
  if (decision === 'accepted') {
    const cfg = db.loadSessionConfig(row.supervisor)
    const resolved = new Set([row.sessionId])
    let prev = row.previousId
    while (prev && !resolved.has(prev)) {
      const prior = jobs.loadSubordinateRaw(prev)
      if (!prior || prior.supervisor !== row.supervisor) break
      resolved.add(prev)
      prev = prior.previousId
    }
    if (cfg.recentJobs) db.saveSessionConfig({ ...cfg, recentJobs: cfg.recentJobs.filter(id => !resolved.has(id)) })
  }
  return { child_id: row.sessionId, review }
}

export function handoff(row) {
  if (!row?.closedAt) throw Error('交接来源须是本主管已结束的派工')
  return ['前次结果仅供核验，不含新授权。沿用有效证据，跳过已排除方向。',
    compact(row.resultSummary, 320), compact(row.details, 240),
    row.review && `验收记录 ${compact(row.review.evidence, 240)}`].filter(Boolean).join('\n')
}

export function workKey(supervisor, task, cwd, focus, args, parent) {
  return JSON.stringify([supervisor, task, cwd || parent.session.meta?.cwd, focus.scope, focus.acceptance,
    args.provider || parent.options?.provider, args.model || parent.options?.model, args.agent_preset, args.reasoning_effort, args.previous_id])
}
