// Zero-token delegation watchdog: pure functions only. No timers, no IO, no AI turns.
// A "pending" dispatch is { subordinate, title, at } where `at` is the dispatch epoch ms.

const DEFAULT_TIMEOUT = 30 * 60 * 1000
const DEFAULT_MAX_ISSUE = 3
const DEFAULT_MAX_CHECK_ATTEMPTS = 3

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export function delegationTimeoutMs() {
  return num(process.env.SUPERVISOR_DELEGATION_TIMEOUT_MS, DEFAULT_TIMEOUT) || DEFAULT_TIMEOUT
}

export function maxIssuePerTrigger() {
  const n = num(process.env.SUPERVISOR_MAX_ISSUE_PER_TRIGGER, DEFAULT_MAX_ISSUE)
  return n > 0 ? Math.floor(n) : DEFAULT_MAX_ISSUE
}

/**
 * 同一张检查单最多提醒几次。达到上限后自动 resolve（outcome=stalled），不再 30 分钟一次重发。
 * 环境变量：SUPERVISOR_MAX_CHECK_ATTEMPTS，默认 3。
 */
export function maxCheckAttempts() {
  const n = num(process.env.SUPERVISOR_MAX_CHECK_ATTEMPTS, DEFAULT_MAX_CHECK_ATTEMPTS)
  return n > 0 ? Math.floor(n) : DEFAULT_MAX_CHECK_ATTEMPTS
}

export function normalizePending(pending) {
  const list = pending instanceof Map ? [...pending.values()] : Array.isArray(pending) ? pending : []
  return list.filter(d => d && d.subordinate)
}

function latestTicket(checks, dispatch) {
  const at = num(dispatch.at)
  return (
    (checks || [])
      .filter(c => c && c.subordinate === dispatch.subordinate && num(c.dispatchedAt) >= at)
      .sort((a, b) => num(b.dispatchedAt) - num(a.dispatchedAt))[0] || null
  )
}

/**
 * 自动关闭一张不再需要主管回报的检查单。写 resolvedAt/outcome/autoResolved 并记 checkLog，
 * 让 supervisor_status 与历史审计仍能看到它为何消失。
 */
function autoResolve(ticket, now, reason, outcome, logs) {
  ticket.resolvedAt = now
  ticket.outcome = outcome
  ticket.autoResolved = true
  ticket.resolveReason = reason
  logs.push({
    at: now,
    checkId: ticket.id,
    subordinate: ticket.subordinate,
    action: 'auto-resolve',
    reason,
    outcome,
    attempts: num(ticket.attempts),
  })
}

/**
 * Plan the next watchdog pass.
 * - a dispatch younger than `timeoutMs` is skipped;
 * - a resolved ticket covers every dispatch at or before its `dispatchedAt`;
 * - at most `maxIssue` tickets are issued per pass, the rest queue in `remaining`;
 * - an already-issued but unresolved ticket is re-issued once `timeoutMs` has passed
 *   since its last issue, which is what keeps a non-reporting subordinate reminded;
 * - a ticket whose subordinate was closed/deleted, or whose `attempts` reached
 *   `maxAttempts`, is auto-resolved (abandoned/stalled) and never re-issued.
 */
export function planChecks({
  checks = [],
  pending = [],
  now = Date.now(),
  timeoutMs = delegationTimeoutMs(),
  maxIssue = maxIssuePerTrigger(),
  maxAttempts = maxCheckAttempts(),
} = {}) {
  const next = (checks || []).map(c => ({ ...c }))
  const issue = []
  const remaining = []
  const logs = []
  const openIds = new Set(normalizePending(pending).map(d => String(d.subordinate)))

  // 收敛：检查单如果已经不可能/不应该再由主管回报，就直接关掉，绝不无限重发。
  //  - 对应下属登记已关闭或已不存在：没人会再汇报，保留只会每 30 分钟刷一次屏；
  //  - 提醒次数达到上限：主管始终不回报，继续提醒没有意义。
  // 这一步不看超时窗口，避免关单要再等一个 30 分钟周期。
  for (const ticket of next) {
    if (ticket.resolvedAt) continue
    const subordinate = String(ticket.subordinate || '')
    if (!subordinate || !openIds.has(subordinate)) {
      autoResolve(ticket, now, 'subordinate-closed', 'abandoned', logs)
      continue
    }
    if (num(ticket.attempts) >= maxAttempts) {
      autoResolve(ticket, now, 'attempts-exceeded', 'stalled', logs)
    }
  }

  for (const dispatch of normalizePending(pending)) {
    const dispatchedAt = num(dispatch.at)
    if (!dispatchedAt) continue
    if (now - dispatchedAt < timeoutMs) continue

    const ticket = latestTicket(next, dispatch)
    if (ticket && ticket.resolvedAt) continue

    if (ticket) {
      const last = Math.max(num(ticket.issuedAt), num(ticket.dispatchedAt))
      if (now - last < timeoutMs) continue
      if (issue.length >= maxIssue) {
        remaining.push(ticket)
        continue
      }
      ticket.attempts = num(ticket.attempts) + 1
      ticket.issuedAt = now
      ticket.lastIssueAt = now
      issue.push(ticket)
      logs.push({ at: now, checkId: ticket.id, subordinate: ticket.subordinate, action: 'reissue', attempts: ticket.attempts })
      continue
    }

    const created = {
      id: `chk-${dispatchedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      subordinate: dispatch.subordinate,
      title: dispatch.title || '',
      dispatchedAt,
      createdAt: now,
      attempts: 0,
      issuedAt: 0,
      resolvedAt: 0,
      outcome: '',
    }
    next.push(created)
    if (issue.length >= maxIssue) {
      remaining.push(created)
      continue
    }
    created.attempts = 1
    created.issuedAt = now
    created.lastIssueAt = now
    issue.push(created)
    logs.push({ at: now, checkId: created.id, subordinate: created.subordinate, action: 'issue', attempts: 1 })
  }

  // 兜底：上面第一段收敛之后仍未解决、且还在单独等待的检查单，到期才重发。
  for (const ticket of next) {
    if (ticket.resolvedAt || issue.includes(ticket) || remaining.includes(ticket)) continue
    if (now - Math.max(num(ticket.issuedAt), num(ticket.createdAt)) < timeoutMs) continue
    if (issue.length >= maxIssue) { remaining.push(ticket); continue }
    ticket.attempts = num(ticket.attempts) + 1
    ticket.issuedAt = ticket.lastIssueAt = now
    issue.push(ticket)
    logs.push({ at: now, checkId: ticket.id, subordinate: ticket.subordinate, action: 'reissue', attempts: ticket.attempts })
  }
  return { checks: next, issue, remaining, logs }
}

/** Epoch ms of the next moment something needs attention, or `Infinity` when nothing is pending. */
export function nextWakeAt(pending = [], checks = [], now = Date.now(), timeoutMs = delegationTimeoutMs()) {
  const list = normalizePending(pending)
  let best = Infinity
  for (const dispatch of list) {
    const dispatchedAt = num(dispatch.at)
    if (!dispatchedAt) continue
    const ticket = latestTicket(checks, dispatch)
    if (ticket && ticket.resolvedAt) continue
    const last = ticket ? Math.max(num(ticket.issuedAt), num(ticket.dispatchedAt)) : dispatchedAt
    const due = last + timeoutMs
    if (due <= now) return now
    if (due < best) best = due
  }
  return best
}

/** Dispatches with no resolved ticket — the ones the supervisor still owes an answer for. */
export function dueDispatches(pending = [], checks = [], now = Date.now(), timeoutMs = delegationTimeoutMs()) {
  const out = []
  for (const dispatch of normalizePending(pending)) {
    const dispatchedAt = num(dispatch.at)
    if (!dispatchedAt) continue
    const ticket = latestTicket(checks, dispatch)
    if (ticket && ticket.resolvedAt) continue
    if (now - dispatchedAt < timeoutMs) continue
    out.push({ ...dispatch, at: dispatchedAt, checkId: ticket ? ticket.id : null })
  }
  return out
}

function minutes(ms) {
  return Math.max(0, Math.round(ms / 60000))
}

export function renderCheckRequest(tickets, remaining = [], now = Date.now()) {
  const out = ['<supervisor-check>']
  out.push(`你有 ${tickets.length} 张到期检查单（本次最多 3 张，其余 ${remaining.length} 张排队）。`)
  out.push('请用 supervisor_status 或对下属会话的 wait/read 类手段核实状态，然后用 supervisor_check_report 逐张回报。')
  out.push('')
  tickets.forEach((t, i) => {
    out.push(`### 检查单 ${i + 1}/${tickets.length}`)
    out.push(`- 检查单 ID：${t.id}`)
    out.push(`- 下属会话：${t.subordinate}`)
    out.push(`- 标题：${t.title || '(未命名)'}`)
    out.push(`- 派发时间：${new Date(num(t.dispatchedAt)).toISOString()}`)
    out.push(`- 已等待：${minutes(now - num(t.dispatchedAt))} 分钟`)
    out.push(`- 第 ${num(t.attempts, 1)} 次提醒`)
    out.push('')
  })
  out.push('回报取值：running（仍在运行）/ resumed（已恢复推进）/ stalled（停滞）/ done（已完成）。')
  out.push('每张检查单必须回报一次才会关闭；未回报会继续提醒。')
  out.push('</supervisor-check>')
  return out.join('\n')
}

export function renderReminder(tickets, now = Date.now()) {
  if (!tickets.length) return ''
  const lines = ['<supervisor-reminder>', '以下检查单已下发但你尚未回报，请立刻用 supervisor_check_report 逐个回报：']
  for (const t of tickets) {
    lines.push(`- ${t.id} · 下属 ${t.subordinate} · 已等待 ${minutes(now - num(t.dispatchedAt))} 分钟 · 第 ${num(t.attempts, 1)} 次提醒`)
  }
  lines.push('</supervisor-reminder>')
  return lines.join('\n')
}

/** Tickets issued but never resolved — the persistent-reminder set. */
export function unresolvedIssued(checks = []) {
  return (checks || []).filter(c => num(c.issuedAt) > 0 && !c.resolvedAt)
}
