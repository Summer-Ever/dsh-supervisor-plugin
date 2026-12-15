import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import path from 'node:path'
import { appendReport, loadSessionConfig, newCheckId, saveSessionConfig } from './store.mjs'
import { closeSubordinate, listSubordinates, loadSubordinateRaw, updateSubordinate } from './subordinates.mjs'
import { deliverToAgent, formatCallback, formatEvictionNotice } from './notify.mjs'
const EVICTION_TERMINAL_REASONS = new Set(['evicted', 'eviction-failed'])
// 不允许被容量回收的“等待外部输入”状态：子代理正在等主管/用户答复，回收会静默丢失请求。
const EVICTION_PROTECTED_STATUSES = new Set(['blocked', 'need-approval'])
// 记录终态：登记已关闭，或已经落到这些结果状态。终态记录不再接受迟到汇报覆盖。
const TERMINAL_RECORD_STATUSES = new Set(['done', 'failed', 'aborted', 'canceled', 'evicted'])
// 容量回收的最大尝试次数：宿主持续报容量错误时，防止在一次派发里无限回收/重试。
const MAX_EVICT_ATTEMPTS = 20
// 重启恢复：上一进程遗留、仍处于开放状态的派发行。宿主重启/插件重载会让 activation.result 以
// AbortError 结算，但子代理可能仍在运行，绝不能按 aborted 终态关闭，否则完成回调与 watchdog 跟踪都会丢。
const RECOVERABLE_OPEN_STATUSES = new Set(['starting', 'running', 'recovering', 'unknown'])
const INTERRUPTED_STATUS = 'recovering'
const RECOVERED_STATUS = 'recovered'
const RECOVERED_CLOSE_REASON = 'recovered-after-restart'
const MAX_RECOVERY_SUMMARY_CHARS = 4000
// 回调失败原因写入登记前截断，避免把超长/含敏感串的错误体落盘（脱敏见 sanitizeCallbackError）。
const MAX_CALLBACK_ERROR_CHARS = 500

/** 把投递错误压成一行可落库的文本：去凭据样式串、截断到 MAX_CALLBACK_ERROR_CHARS。 */
function sanitizeCallbackError(raw) {
  const text = String(raw ?? 'unknown error').replace(/\s+/g, ' ').trim() || 'unknown error'
  const redacted = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abps]-[A-Za-z0-9-]{8,})/g, '[redacted]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1$2[redacted]')
  return redacted.slice(0, MAX_CALLBACK_ERROR_CHARS)
}

function normalizeDispatchCwd(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error('cwd 必须是字符串')
  const value = raw.trim()
  if (!value) return undefined
  if (value.includes('\0')) throw new Error('cwd 不能包含空字符')
  if (!path.isAbsolute(value)) throw new Error(`cwd 必须是绝对路径: ${value}`)
  let stat
  try {
    stat = statSync(value)
  } catch {
    throw new Error(`cwd 不存在: ${value}`)
  }
  if (!stat.isDirectory()) throw new Error(`cwd 不是目录: ${value}`)
  return path.resolve(value)
}

function runtimeStatus(ctx, sessionId) {
  try {
    const found = ctx?.agents?.get?.(String(sessionId))
    const agent = found?.agent ?? found
    return agent?.status ?? 'missing'
  } catch {
    return 'missing'
  }
}

function runtimeInbox(ctx, sessionId) {
  try {
    const found = ctx?.agents?.get?.(String(sessionId))
    const agent = found?.agent ?? found
    if (!agent?.inbox) return null
    return {
      nextTurn: agent.inbox.nextTurn?.length ?? 0,
      nextStep: agent.inbox.nextStep?.length ?? 0,
    }
  } catch {
    return null
  }
}

const MAX_RUNTIME_ISSUE_CHARS = 2000

/** `agent/status`/`agent/disposed` 是瞬时事件：延迟复核，避免把刚完成/刚转 running 当成异常。 */
function runtimeAlertDelayMs() {
  const value = Number(process.env.SUPERVISOR_RUNTIME_ALERT_DELAY_MS)
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 60_000) : 3000
}

/** 同一 child 同类异常的提醒冷却，防止工具错误风暴刷屏。 */
function runtimeAlertCooldownMs() {
  const value = Number(process.env.SUPERVISOR_RUNTIME_ALERT_COOLDOWN_MS)
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 3_600_000) : 60_000
}

/** 终态回调投递的总尝试次数上限（含首次）：用尽即收口为「投递失败」，绝不无限重投。 */
/** 把任意 thrown / DSH ToolError `{name, code, reason}` 转成可读文本。 */
function describeThrown(value) {
  if (value == null) return 'unknown error'
  if (typeof value === 'string') return value
  if (value instanceof Error) {
    return value.message ? `${value.name || 'Error'}: ${value.message}` : String(value)
  }
  const parts = []
  if (value.name) parts.push(String(value.name))
  if (value.code) parts.push(`(${String(value.code)})`)
  let tail = ''
  if (value.reason) tail = String(value.reason)
  else if (value.message) tail = String(value.message)
  if (tail) parts.push(`- ${tail}`)
  if (parts.length === 0) {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return parts.join(' ')
}

export function runtime(ctx, config, deliver) {
  // 每个插件实例一份在途派发表：childId -> { activation, controller, task, supervisorId, name, title, startedAt }
  const active = new Map()
  // 达到宿主 maxActiveSubagents 时，是否回收最早的空闲子代理再重试派发。
  const evictIdleOnCapacity = config.evictIdleOnCapacity !== false

  // 运行时异常提醒状态：签名去重 + 同类冷却 + 每 child 一个延迟复核定时器。
  const runtimeAlertKeys = new Set()
  const runtimeAlertAt = new Map()
  const deferredRuntimeChecks = new Map()

  // 本运行时实例 id：登记行写入 ownerInstance，重启恢复时据此区分“本进程新建的”和“上一进程遗留的”。
  const instanceId = randomUUID()
  // 重启后仍在跟踪的遗留派发：childId -> { supervisor, title, name, task, since }
  const recovering = new Map()
  // agent/disposed 后的延迟结算定时器：给宿主恢复/热重载留出时间，避免把刚复活的子代理误判为已结束。
  const recoveryTimers = new Map()

  function clearRuntimeState(childId) {
    const pending = deferredRuntimeChecks.get(childId)
    if (pending) {
      clearTimeout(pending.timer)
      deferredRuntimeChecks.delete(childId)
    }
    const prefix = `${childId}:`
    for (const key of runtimeAlertKeys) {
      if (key.startsWith(prefix)) runtimeAlertKeys.delete(key)
    }
    for (const key of runtimeAlertAt.keys()) {
      if (key.startsWith(prefix)) runtimeAlertAt.delete(key)
    }
  }

  function childIdOf(agent) {
    return String(agent?.id || agent?.session?.id || '')
  }

  /** 重启恢复的结算延迟：给宿主恢复子代理的事件一点时间，避免 dispose 早于复活的误判。 */
  function recoverySettleDelayMs() {
    const value = Number(process.env.SUPERVISOR_RECOVERY_SETTLE_DELAY_MS)
    return Number.isFinite(value) && value >= 0 ? Math.min(value, 60_000) : 1000
  }

  function agentOf(childId) {
    try {
      const found = ctx?.agents?.get?.(String(childId))
      return found?.agent ?? found ?? null
    } catch {
      return null
    }
  }

  function forgetRecovery(childId) {
    const id = String(childId || '')
    if (!id) return
    recovering.delete(id)
    const timer = recoveryTimers.get(id)
    if (timer) clearTimeout(timer)
    recoveryTimers.delete(id)
  }

  /**
   * 接管一条上一进程遗留的派发行：把终态/开放状态统一改回 `recovering` 并重新打开，
   * 等该 child 真正结算（disposed + 不在线）时补发回调。只动本插件自己的登记，不碰别的 supervisor。
   */
  function trackRecovery(row, { reopened = false } = {}) {
    const childId = String(row?.sessionId || '')
    if (!childId) return null
    const now = Date.now()
    const next = updateSubordinate(childId, {
      status: INTERRUPTED_STATUS,
      stopReason: '',
      closeReason: '',
      closedAt: 0,
      completedAt: 0,
      callbackPending: false,
      recoveryPending: true,
      interruptedAt: now,
      recoveredAt: now,
      recoveryCount: Number(row?.recoveryCount || 0) + 1,
      ownerInstance: instanceId,
      ...(reopened ? { reopenedAt: now } : {}),
    })
    if (!next) return null
    recovering.set(childId, {
      supervisor: String(next.supervisor || row?.supervisor || ''),
      title: next.title || row?.title || '',
      name: next.name || row?.name || '',
      task: next.task || row?.task || '',
      since: now,
    })
    appendReport({
      kind: reopened ? 'recovery-reopen' : 'recovery',
      sessionId: childId,
      supervisor: next.supervisor,
      outcome: INTERRUPTED_STATUS,
      summary: reopened
        ? '重启恢复：上一进程把仍在运行的子代理误标 aborted，已重新打开跟踪'
        : '重启恢复：接管上一进程遗留的在途派发，等待真正的结算事件',
    })
    return next
  }

  /**
   * activation.result 以 AbortError 结算（宿主重启/插件重载/会话停止）时调用：
   * 不再把它当 aborted 终态关闭，而是保留在途跟踪，等 agent 真结束或主管汇报。
   * 用户主动取消走 cancel()，会先写 closedAt/status=canceled，不会走到这里。
   */
  function markInterrupted(row, result = {}) {
    const childId = String(row?.sessionId || '')
    if (!childId) return null
    const current = loadSubordinateRaw(childId)
    if (!current || Number(current.closedAt || 0) > 0) return current
    if (current.cancelRequestedAt) return current
    const at = Date.now()
    const next = updateSubordinate(childId, {
      status: INTERRUPTED_STATUS,
      stopReason: 'interrupted',
      closeReason: '',
      closedAt: 0,
      completedAt: 0,
      callbackPending: false,
      interruptedAt: at,
      interruptedReason: 'activation-aborted',
      ownerInstance: instanceId,
    })
    if (!next) return null
    recovering.set(childId, {
      supervisor: String(next.supervisor || ''),
      title: next.title || '',
      name: next.name || '',
      task: next.task || '',
      since: at,
    })
    appendReport({
      kind: 'activation-interrupted',
      sessionId: childId,
      supervisor: next.supervisor,
      outcome: INTERRUPTED_STATUS,
      summary: `activation result: ${String(result.stopReason || result.name || 'aborted')}；保留跟踪等待恢复或主管汇报`,
    })
    return next
  }

  /**
   * 恢复回调投递失败的落库收口：`closedAt` 已是终态不回滚，只把失败事实写进登记，
   * 让 `supervisor_status({ child_id })` 与 watchdog 能看到 `callbackFailed/callbackError/callbackFailedAt`。
   * 错误文本截断并脱敏，绝不把凭据写进状态文件。
   */
  function settleRecoveryCallbackFailed(childId, reason) {
    const message = sanitizeCallbackError(reason)
    const row = loadSubordinateRaw(childId)
    try {
      updateSubordinate(childId, {
        callbackFailed: true,
        callbackError: message,
        callbackFailedAt: Date.now(),
        callbackAttempts: Number(row?.callbackAttempts || 0) + 1,
        // 已关闭记录不再回到 pending（见 pendingFor），失败只通过 callbackFailed 可见。
        callbackPending: false,
      })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-supervisor: persist recovery callback failure for ${childId} failed: ${error?.message ?? String(error)}`)
    }
    appendReport({
      kind: 'callback-failed',
      sessionId: String(childId),
      supervisor: String(row?.supervisor || ''),
      outcome: RECOVERED_STATUS,
      summary: message,
    })
    ctx.logger?.warn?.(`dsh-supervisor: recovery callback for child ${childId} to ${row?.supervisor || '(unknown)'} failed and was recorded as callbackFailed: ${message}`)
  }

  /**
   * 重启后补发回调：确认 child 已不在线、登记仍开放且仍处于 recovering，才落 `recovered` 终态并投递。
   * 结果本身无法重建，回调明确告知“结算中断、需人工核对”，而不是伪造 done/failed。
   */
  function settleRecovered(childId) {
    const id = String(childId || '')
    const track = recovering.get(id)
    if (!track) return false
    const row = loadSubordinateRaw(id)
    if (!row) { forgetRecovery(id); return false }
    if (Number(row.closedAt || 0) > 0) { forgetRecovery(id); return false }
    if (!['recovering', 'unknown'].includes(String(row.status || ''))) { forgetRecovery(id); return false }
    if (agentOf(id)) return false
    const at = Date.now()
    const last = String(row.resultSummary || row.summary || '').trim()
    const summary = `插件/宿主重启中断了本次派发的结算句柄；子代理会话已结束，最终结果未能自动回填。最后进展：${last || '(无)'}`
    const next = updateSubordinate(id, {
      status: RECOVERED_STATUS,
      stopReason: RECOVERED_CLOSE_REASON,
      completedAt: at,
      closedAt: at,
      closeReason: RECOVERED_CLOSE_REASON,
      callbackPending: true,
    })
    if (!next) { forgetRecovery(id); return false }
    forgetRecovery(id)
    appendReport({
      kind: 'recovery-settle',
      sessionId: id,
      supervisor: next.supervisor,
      outcome: RECOVERED_STATUS,
      summary,
    })
    const supervisorId = track.supervisor || next.supervisor
    // 回调投递是异步的：失败必须回写登记，否则 closedAt 已落库而 callbackFailed 永远为空，
    // watchdog 与状态页都看不到「丢了一条回调」。成功则清掉历史失败痕迹，避免误报。
    Promise.resolve()
      .then(() => deliver(id, supervisorId, formatCallback({
        childId: id,
        name: track.name,
        title: track.title,
        task: track.task,
        status: RECOVERED_STATUS,
        stopReason: RECOVERED_CLOSE_REASON,
        summary: summary.slice(0, MAX_RECOVERY_SUMMARY_CHARS),
        details: row.details,
      }), RECOVERED_STATUS))
      .then(
        (delivered) => {
          if (delivered === false) {
            const reason = `恢复回调未送达（deliver 返回 false）：主管 ${supervisorId} 无接收通道`
            settleRecoveryCallbackFailed(id, reason)
            return
          }
          updateSubordinate(id, {
            callbackFailed: false,
            callbackError: '',
            callbackPending: false,
            callbackAt: Date.now(),
          })
        },
        (error) => {
          settleRecoveryCallbackFailed(id, `${error?.message ?? String(error)}`)
        },
      )
    return true
  }

  function scheduleRecoverySettle(childId) {
    const id = String(childId || '')
    if (!recovering.has(id)) return false
    const existing = recoveryTimers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      recoveryTimers.delete(id)
      try {
        settleRecovered(id)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-supervisor: settle recovered ${id} failed: ${error?.message ?? String(error)}`)
      }
    }, recoverySettleDelayMs())
    timer.unref?.()
    recoveryTimers.set(id, timer)
    return true
  }

  /**
   * 插件 apply 时的重启恢复扫描。DSH 重启会重建 ctx 与插件实例，但子代理会话可能仍然活着；
   * 上一进程留下的记录于是停在 running/starting（开放）或已被误标 aborted（关闭）。
   *  - agent 仍在 ctx.agents 里：接管为 `recovering`，等它结算时补发回调；
   *  - agent 不在线但记录开放：标 `unknown` 保留待办，不再冒充 running；
   *  - 已关闭且 closeReason=aborted、agent 仍在线：重开跟踪（修复被误标的历史行）。
   * 返回计数供日志/测试使用。
   */
  function reconcileInterrupted() {
    const result = { scanned: 0, adopted: 0, reopened: 0, unknown: 0, tracked: 0 }
    let rows = []
    try {
      rows = listSubordinates()
    } catch (error) {
      ctx.logger?.warn?.(`dsh-supervisor: list subordinates for recovery failed: ${error?.message ?? String(error)}`)
      return result
    }
    for (const row of rows) {
      result.scanned += 1
      try {
        const childId = String(row?.sessionId || '')
        if (!childId) continue
        if (row.ownerInstance === instanceId) continue
        if (row.cancelRequestedAt) continue
        const status = String(row.status || '')
        const closed = Number(row.closedAt || 0) > 0
        const agent = agentOf(childId)
        if (closed) {
          const wronglyAborted = status === 'aborted' && String(row.closeReason || '') === 'aborted'
          if (!wronglyAborted || !agent) continue
          trackRecovery(row, { reopened: true })
          result.reopened += 1
          continue
        }
        if (!RECOVERABLE_OPEN_STATUSES.has(status)) continue
        if (agent) {
          trackRecovery(row)
          result.adopted += 1
          continue
        }
        updateSubordinate(childId, {
          status: 'unknown',
          stopReason: '',
          callbackPending: false,
          recoveryPending: true,
          interruptedAt: Date.now(),
        })
        result.unknown += 1
      } catch (error) {
        ctx.logger?.warn?.(`dsh-supervisor: reconcile subordinate ${row?.sessionId || ''} failed: ${error?.message ?? String(error)}`)
      }
    }
    result.tracked = recovering.size
    return result
  }

  function isCapacityError(error) {
    const code = String(error?.code || '')
    return code === 'ACTIVATION_LIMIT_REACHED'
      || /ACTIVATION_LIMIT_REACHED/.test(String(error?.message || ''))
  }

  function inboxCount(inbox) {
    if (!inbox) return 0
    return Number(inbox.nextTurn || 0) + Number(inbox.nextStep || 0)
  }

  /** 记录是否已被容量回收。 */
  function isEvictedEntry(entry) {
    return entry?.status === 'evicted' || entry?.closeReason === 'evicted'
  }

  /** 记录是否处于回收终态：evicted 或 eviction-failed。两者都由插件收口，不接受迟到的完成/进度覆盖。 */
  function isEvictionTerminalEntry(entry) {
    if (!entry) return false
    const reason = String(entry.closeReason || entry.stopReason || '')
    return String(entry.status || '') === 'evicted' || EVICTION_TERMINAL_REASONS.has(reason)
  }

  /** 记录是否已经终结、不能再被迟到汇报覆盖（已关闭，或已落到 done/failed/aborted/canceled/evicted）。 */
  function isTerminalRecord(entry) {
    if (!entry) return false
    if (Number(entry.closedAt || 0) > 0) return true
    return TERMINAL_RECORD_STATUSES.has(String(entry.status || ''))
  }

  /**
   * 同步复核候选子代理是否仍可回收。返回空串表示可回收，否则返回跳过原因。
   *
   * 扫描候选与真正回收之间隔着 `await hasLiveDescendants()`，这段时间里子代理可能：
   * 重新进入 running、收到新的 inbox 消息、激活结果结算并已投递完成回调、被取消/abort、
   * 或在 blocked/need-approval 状态下等待外部输入。因此**每一处 await 之后都必须重新调用**；
   * 且从本函数返回 '' 到 `active.delete()` 之间不允许再出现 await，否则复检形同虚设。
   */
  function evictionBlockedReason({ childId, entry, supervisorId }) {
    if (!entry) return 'entry-missing'
    if (active.get(childId) !== entry) return 'entry-replaced'
    if (entry.supervisorId !== supervisorId) return 'wrong-supervisor'
    if (entry.resultSettled) return 'result-settled'
    if (entry.controller?.signal?.aborted) return 'aborted'
    const status = runtimeStatus(ctx, childId)
    if (status !== 'idle') return `runtime-${status}`
    if (inboxCount(runtimeInbox(ctx, childId)) > 0) return 'inbox-pending'
    const raw = loadSubordinateRaw(childId)
    if (!raw) return 'record-missing'
    if (Number(raw.closedAt || 0) > 0) return 'record-closed'
    // blocked/need-approval 正在等主管或用户答复，回收会静默丢掉这个请求。
    if (EVICTION_PROTECTED_STATUSES.has(String(raw.status || ''))) return `record-${raw.status}`
    if (isEvictionTerminalEntry(raw)) return 'record-evicted'
    return ''
  }

  /**
   * 判断 child 是否还有活着的后代（孙代理）。
   * 有后代时绝不回收：dispose 会连同整棵子树一起销毁，可能误杀正在 running 的孙代理。
   * 宿主没有提供 listDescendants（旧版本/测试替身）时按“无后代”处理；查询失败时保守按“有后代”跳过。
   */
  async function hasLiveDescendants(childId) {
    const list = ctx?.subagents?.listDescendants
    if (typeof list !== 'function') return false
    try {
      const rows = await list.call(ctx.subagents, childId)
      return Array.isArray(rows) && rows.length > 0
    } catch (error) {
      ctx.logger?.warn?.(`dsh-supervisor: inspect descendants of ${childId} failed: ${error?.message ?? String(error)}`)
      return true
    }
  }

  /** 回收失败时把登记明确收口并通知主管，避免记录永久悬挂、子代理变成无人跟踪的孤儿。 */
  async function failEviction({ childId, entry, supervisorId, error }) {
    const summary = `容量回收失败：${entry?.name || childId}（${entry?.title || '未命名任务'}）dispose 抛错：${String(error?.stack || error?.message || error || 'unknown error').slice(0, 2000)}`
    updateSubordinate(childId, {
      status: 'failed',
      stopReason: 'eviction-failed',
      resultSummary: summary,
      completedAt: Date.now(),
      callbackPending: true,
    })
    closeSubordinate(childId, 'eviction-failed')
    appendReport({ kind: 'eviction-failed', sessionId: childId, supervisor: supervisorId, outcome: 'failed', summary })
    await deliver(childId, supervisorId, formatCallback({ childId, name: entry.name, title: entry.title, task: entry.task,
      status: 'failed', stopReason: 'eviction-failed', summary }), 'failed')
  }

  /**
   * 回收本主管最早创建、且当前空闲且没有待处理 inbox 的子代理。
   * 只回收本插件登记在 active 表中、且由同一个主管派发的子代理，绝不碰其他会话/其他主管的代理。
   * 有活后代的、running/starting 的、inbox 非空的、结果已结算的、blocked/need-approval 的一律跳过。
   * 回收成功后发一条独立的 `<supervisor-eviction>` 通知，主管不会“无感”。
   * @returns 被回收的 childId，或 null（没有可回收对象）。
   */
  async function evictOldestIdleChild(supervisorId) {
    const candidates = []
    for (const [childId, entry] of active) {
      if (!entry || entry.supervisorId !== supervisorId) continue
      candidates.push([childId, entry])
    }
    // 先按创建时间排序；同一毫秒内用自增序号保证 FIFO 确定性。
    candidates.sort(
      (a, b) =>
        Number(a[1].startedAt || 0) - Number(b[1].startedAt || 0) ||
        Number(a[1].seq || 0) - Number(b[1].seq || 0),
    )
    for (const [childId, entry] of candidates) {
      // 第一道同步复核：在 await 之前过滤明显不可回收的候选，避免无谓的后代查询。
      if (evictionBlockedReason({ childId, entry, supervisorId })) continue
      // 有活后代的不能回收：dispose 会连坐整棵子树。
      if (await hasLiveDescendants(childId)) continue
      // 第二道同步复核（TOCTOU）：await 期间子代理可能重新 running、收到 inbox 消息、
      // 结算结果并已投递完成回调、被取消，或被汇报成 blocked/need-approval。
      const blocked = evictionBlockedReason({ childId, entry, supervisorId })
      if (blocked) {
        ctx.logger?.info?.(`dsh-supervisor: skip evicting ${childId}: ${blocked}`)
        continue
      }
      // 复检通过到 active.delete 之间不再有 await。先移出在途表：
      // dispose 触发 result 时 finalizeChild 因 active 缺失而不再产生完成/失败回调。
      active.delete(childId)
      clearRuntimeState(childId)
      try {
        entry.controller?.abort?.()
        await Promise.resolve(entry.activation?.dispose?.())
      } catch (error) {
        ctx.logger?.warn?.(`dsh-supervisor: evict ${childId} failed: ${error?.message ?? String(error)}`)
        await failEviction({ childId, entry, supervisorId, error })
        continue
      }
      const summary = `容量回收：清除最早空闲子代理 ${entry.name || childId}（${entry.title || '未命名任务'}）`
      updateSubordinate(childId, {
        status: 'evicted',
        stopReason: 'evicted',
        resultSummary: summary,
        completedAt: Date.now(),
        // 回收通知是否送达在下面按投递结果改写；先按“待送达”落库，避免中途崩溃后无人追踪。
        callbackPending: true,
      })
      closeSubordinate(childId, 'evicted')
      appendReport({
        kind: 'eviction',
        sessionId: childId,
        supervisor: supervisorId,
        outcome: 'evicted',
        summary,
      })
      // 回收是插件主动终止，不冒充完成回调：用独立标签通知主管，说明槽位已被回收。
      const delivered = await deliver(childId, supervisorId, formatEvictionNotice({ childId,
        name: entry.name, title: entry.title, task: entry.task, summary, reason: '宿主容量到达上限，回收最早空闲子代理以腾出槽位' }), 'evicted')
      if (delivered) updateSubordinate(childId, { evictionNoticeAt: Date.now() })
      return childId
    }
    return null
  }

  /** 调用 startActivation；遇到宿主容量上限时按 FIFO 回收空闲子代理后重试（最多 MAX_EVICT_ATTEMPTS 次）。 */
  async function startActivationWithEviction(spec, supervisorId) {
    let attempts = 0
    while (true) {
      try {
        return await ctx.subagents.startActivation(spec)
      } catch (error) {
        attempts += 1
        if (!evictIdleOnCapacity || !isCapacityError(error) || attempts >= MAX_EVICT_ATTEMPTS) throw error
        const evicted = await evictOldestIdleChild(supervisorId)
        if (!evicted) throw error
        ctx.logger?.info?.(`dsh-supervisor: capacity reached, evicted idle child ${evicted}; retry dispatch`)
      }
    }
  }

  function createRuntimeCheck({ supervisorId, childId, kind, title, detail }) {
    try {
      const cfg = loadSessionConfig(supervisorId)
      const now = Date.now()
      const check = {
        id: newCheckId(),
        subordinate: childId,
        title: title || '',
        kind,
        source: 'runtime',
        detail: String(detail || '').slice(0, MAX_RUNTIME_ISSUE_CHARS),
        // 运行时检查单不是 watchdog 派发单：dispatchedAt=0 让 watchdog 忽略它，避免掩盖真正的超时工单。
        dispatchedAt: 0,
        createdAt: now,
        attempts: 1,
        issuedAt: now,
        lastIssueAt: now,
        resolvedAt: 0,
        outcome: '',
      }
      cfg.checks = [...(cfg.checks || []), check]
      saveSessionConfig(cfg)
      return check
    } catch {
      return null
    }
  }

  function formatRuntimeAlert({ childId, name, title, eventName, kind, detail, checkId }) {
    const lines = [
      '<supervisor-alert>',
      `下属会话：${childId}${name ? `（${name}）` : ''}`,
      `标题：${title || '(未命名任务)'}`,
      `事件类型：${eventName}`,
      `异常类型：${kind}`,
      `详情：${detail}`,
    ]
    if (checkId) lines.push(`检查单：${checkId}`)
    lines.push('建议动作：')
    lines.push(`- supervisor_status({ "child_id": "${childId}" }) 查看该子代理当前状态`)
    if (checkId) lines.push(`- supervisor_check_report({ "check_id": "${checkId}", "outcome": "resumed" }) 标记已处理`)
    lines.push(`- supervisor_cancel({ "child_id": "${childId}" }) 如确认卡死或失控，取消该子代理`)
    lines.push('</supervisor-alert>')
    return lines.join('\n')
  }

  function raiseRuntimeAlert({ childId, kind, eventName, signature = '', detail }) {
    const entry = active.get(childId)
    if (!entry || entry.resultSettled) return false
    // 取消/中断是控制动作：交给 activation.result 的 aborted 回调即可，不重复报运行时异常。
    if (entry.controller?.signal?.aborted) return false
    const dedupeKey = `${childId}:${kind}:${signature}`
    if (runtimeAlertKeys.has(dedupeKey)) return false
    const cooldownKey = `${childId}:${kind}`
    const now = Date.now()
    const lastAt = runtimeAlertAt.get(cooldownKey) || 0
    if (now - lastAt < runtimeAlertCooldownMs()) return false

    const issue = String(detail || 'unknown error').slice(0, MAX_RUNTIME_ISSUE_CHARS)
    const check = createRuntimeCheck({
      supervisorId: entry.supervisorId,
      childId,
      kind,
      title: entry.title,
      detail: issue,
    })
    updateSubordinate(childId, {
      runtimeIssue: issue,
      runtimeIssueAt: now,
      runtimeKind: kind,
    })
    deliverToAgent(
      ctx,
      entry.supervisorId,
      formatRuntimeAlert({
        childId,
        name: entry.name,
        title: entry.title,
        eventName,
        kind,
        detail: issue,
        checkId: check?.id || '',
      }),
    )
    runtimeAlertKeys.add(dedupeKey)
    runtimeAlertAt.set(cooldownKey, now)
    return true
  }

  function scheduleDeferredRuntimeCheck({ childId, kind, eventName, detail }) {
    const entry = active.get(childId)
    if (!entry || entry.resultSettled) return false
    if (entry.controller?.signal?.aborted) return false
    const priority = { idle: 1, disposed: 2 }
    const existing = deferredRuntimeChecks.get(childId)
    if (existing) {
      // 已升级为 dispose 的复核不再被 idle 事件覆盖。
      if ((priority[kind] || 0) <= (priority[existing.kind] || 0)) return false
      clearTimeout(existing.timer)
    }
    const delay = runtimeAlertDelayMs()
    const timer = setTimeout(() => {
      deferredRuntimeChecks.delete(childId)
      const current = active.get(childId)
      if (!current || current.resultSettled) return
      if (kind === 'idle') {
        const status = runtimeStatus(ctx, childId)
        // 已重新进入 running（继续推进）或已 dispose（由独立事件处理）时不误报。
        if (status === 'running' || status === 'missing') return
      }
      raiseRuntimeAlert({
        childId,
        kind,
        eventName,
        detail: `${detail}（延迟 ${delay}ms 复核后仍未结算）`,
      })
    }, Math.max(0, delay))
    timer.unref?.()
    deferredRuntimeChecks.set(childId, { timer, kind, eventName, detail })
    return true
  }

  // agent/error：子代理运行中的 Agent 错误（模型/工具循环失败等）。
  ctx.on('agent/error', ({ agent, turn, step, error } = {}) => {
    const childId = childIdOf(agent)
    if (!childId || !active.has(childId)) return
    raiseRuntimeAlert({
      childId,
      kind: 'agent-error',
      eventName: 'agent/error',
      signature: `${turn}:${step}`,
      detail: `turn ${Number(turn) || 0} step ${Number(step) || 0}: ${describeThrown(error)}`,
    })
  })

  // agent/disposed：正常完成时 activation.result 会很快结算并清理 active；延迟复核后仍活跃才告警。
  ctx.on('agent/disposed', ({ agent } = {}) => {
    const childId = childIdOf(agent)
    if (!childId || !active.has(childId)) return
    scheduleDeferredRuntimeCheck({
      childId,
      kind: 'disposed',
      eventName: 'agent/disposed',
      detail: '子代理已 dispose，但派发仍未结算（可能被提前停止或异常退出）',
    })
  })

  // agent/status：AgentStatus 只有 idle | running；idle 后长时间未结算说明可能等待输入或提前停止。
  ctx.on('agent/status', ({ agent, status } = {}) => {
    if (status !== 'idle') return
    const childId = childIdOf(agent)
    if (!childId || !active.has(childId)) return
    scheduleDeferredRuntimeCheck({
      childId,
      kind: 'idle-unreported',
      eventName: 'agent/status idle',
      detail: '子代理空闲但未汇报，可能等待输入或提前停止',
    })
  })

  // agent/created：热重载/重启后宿主恢复子代理会话时，补接管上一进程遗留的行。
  // apply 扫描时该 agent 可能还没恢复，因此这里必须再认一次，否则会漏掉真正还在跑的派发。
  ctx.on('agent/created', ({ agent } = {}) => {
    const childId = childIdOf(agent)
    if (!childId) return
    const row = loadSubordinateRaw(childId)
    if (!row || row.ownerInstance === instanceId || row.cancelRequestedAt) return
    if (!agentOf(childId)) return
    const closed = Number(row.closedAt || 0) > 0
    const status = String(row.status || '')
    const wronglyAborted = closed && status === 'aborted' && String(row.closeReason || '') === 'aborted'
    if (!wronglyAborted && !(!closed && RECOVERABLE_OPEN_STATUSES.has(status))) return
    trackRecovery(row, { reopened: wronglyAborted })
  })

  // agent/disposed 后不立即下结论：延迟确认它没有复活，再补发“结算中断”回调。
  ctx.on('agent/disposed', ({ agent } = {}) => {
    const childId = childIdOf(agent)
    if (!childId) return
    scheduleRecoverySettle(childId)
  })

  // 注意：不再监听 session/event 的 tool/result 错误。工具调用失败（SearchError、FsError、
  // MCP 工具错误等）属于子代理内部执行细节，不向主管生成 supervisor-alert、检查单或回调；
  // 重启恢复只处理“上一进程遗留、但仍在本进程 agents 表里”的派发行。
  if (process.env.SUPERVISOR_RECOVERY_ON_APPLY !== '0') {
    const recovery = reconcileInterrupted()
    if (recovery.adopted || recovery.reopened || recovery.unknown) {
      ctx.logger?.info?.(`dsh-supervisor: recovery scan scanned=${recovery.scanned} adopted=${recovery.adopted} reopened=${recovery.reopened} unknown=${recovery.unknown}`)
    }
  }
  return {active, instanceId, clearRuntimeState, startActivationWithEviction, normalizeDispatchCwd, runtimeStatus, runtimeInbox, isEvictedEntry, isEvictionTerminalEntry, isTerminalRecord, reconcileInterrupted, markInterrupted, settleRecovered, forgetRecovery}
}