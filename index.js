import {recordIssue,marker} from './src/debug.mjs'
import { installMode, modeState, resolveRoute, routeHint, resolveCustomDispatch, customDispatchHint } from './src/routes.mjs'
import { rememberJob, leadBrief, reviewJob, handoff, workKey } from './src/lead.mjs'
import { focusFields, focusText } from './src/focus.mjs'
import { limitsFor, budgetPrompt, account, isFlashModel } from './src/budget.mjs'
import { inbox } from './src/inbox.mjs'
import { observe } from './src/flash.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import * as db from './src/store.mjs'
import * as jobs from './src/subordinates.mjs'
import { runtime } from './src/runtime.mjs'
import { TOOL_SCHEMAS } from './src/schema.mjs'
import { agentOptionsFromArgs, buildChildPrompt, formatActivationResult, normalizeTask, sanitizeName } from './src/dispatch.mjs'
import { deliverToAgent, formatCallback } from './src/notify.mjs'
import { startWatchLoop } from './src/watch-loop.mjs'
import { PROTECTED_SESSION_IDS, backupRoot, planArchive, runArchive, withCreatedAt } from './src/archive.mjs'
import { installSelfWorkGuard, selfWorkWarning, selfWorkGuardWarning, supervisorToolVerdict } from './src/self-work-guard.mjs'
import { appendReportProtocol } from './src/report-protocol.mjs'
import { runStartupCheck } from './src/startup-check.mjs'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { SessionMemoryStore, resolveDataDir, listScoped } from './src/memory-store.mjs'
import { assertGlobalScope } from './src/memory-policy.mjs'
import { POLICY_TEXT, renderMemorySection } from './src/memory-render.mjs'

export const name = 'dsh-supervisor'
export const inject = ['tools', 'agents', 'subagents']

function protocol(ctx, context, budget) {
  try {
    const sessionId = context?.agent?.session?.id
    if (!sessionId) throw Error('缺少 agent.session.id')
    const row = db.loadRegistry().sessions[sessionId]
    const parts = []
    if (row?.supervisor && row.enabled !== false) {
      const settings = db.loadSettings(), cfg = db.loadSessionConfig(sessionId)
      if (settings.enabled && cfg.enabled !== false) {
        const text = db.renderInjection(settings, cfg)
        if (!text?.trim()) throw Error('主管协议为空')
        parts.push(text, '向用户汇报进度直接回复消息。supervisor_report 仅供被派发的下属向上级汇报。supervisor_check_report 仅接受未关闭检查单的 check_id，不能传 child_id。')
        if (cfg.routing) parts.push(routeHint(cfg))
        parts.push(customDispatchHint())
        const brief = leadBrief(cfg)
        if (brief) parts.push(brief)
        const open = cfg.checks.filter(c => !c.resolvedAt)
        if (open.length) parts.push(`逐张调用 supervisor_check_report：${open.map(c => c.id).join('、')}`)
        // 本回合主管已直接编辑 >2 个文件：系统提示每步重算，触发后该回合剩余步骤都带 ⚠ 强制提示。
        const forced = selfWorkWarning(sessionId)
        if (forced) parts.push(forced)
        // 护栏注册失败必须让主管看见，不能只留在日志里。
        const guardDown = selfWorkGuardWarning()
        if (guardDown) parts.push(guardDown)
      }
    }
    const entry = jobs.loadSubordinate(sessionId)
    if (entry) parts.push(jobs.renderSubordinateContract({ sessionId, entry, budget }))
    return parts.join('\n\n')
  } catch (error) {
    ctx.logger?.warn?.(`${name}: 协议注入失败：${error.message}`)
    return ''
  }
}

function owned(id, supervisor) {
  const row = jobs.loadSubordinateRaw(id)
  if (row && (row.sessionId !== id || row.supervisor !== supervisor)) throw Error(`子代理 ${id} 不属于当前主管会话`)
  return row
}

/** 被派发的子代理会话只保留 supervisor_report，其余管理类工具一律拒绝。 */
function denySubordinate(id, tool) {
  const row = jobs.loadSubordinateRaw(id)
  if (row && String(row.sessionId) === String(id)) {
    throw Error(`当前会话是被派发的子代理，supervisor_${tool} 仅供主管会话调用；子代理只能使用 supervisor_report。`)
  }
}

/** 管理类工具只允许“已启用主管模式”的会话调用；身份不可判定时 fail-closed，绝无默认放行。 */
function requireSupervisor(id, tool) {
  denySubordinate(id, tool)
  // 判定统一收口在 self-work-guard 的三态身份函数里：只有 identity === 'supervisor' 才放行。
  const verdict = supervisorToolVerdict({ sessionId: id, tool })
  if (verdict.decision === 'allow') return db.loadRegistry().sessions[String(id)]
  const reason = String(verdict.reason ?? '')
  if (reason.startsWith('registry-unreadable')) {
    throw Error(`无法读取会话登记表，supervisor_${tool} 拒绝执行：${reason.slice('registry-unreadable:'.length).trim()}`)
  }
  if (reason === 'supervisor-disabled') {
    throw Error(`当前会话的主管模式已停用，supervisor_${tool} 拒绝执行。请先调用 supervisor_enable({ enabled: true })。`)
  }
  throw Error(`当前会话未启用主管模式，supervisor_${tool} 仅供主管会话调用。请先调用 supervisor_enable。`)
}

/** supervisor_enable 是进入主管模式的唯一入口，非主管可调用；其余管理类工具一律要求主管身份。 */
function authorize(id, tool) {
  if (tool === 'enable') return denySubordinate(id, tool)
  return requireSupervisor(id, tool)
}

async function cleanup({ older_than_days = 7, dry_run = false }, supervisor) {
  if (!Number.isFinite(older_than_days) || older_than_days < 0 || older_than_days > 3650) throw Error('保留天数须为 0–3650')
  const cutoff = Date.now() - older_than_days * 86400000
  const rows = jobs.listSubordinates().filter(row => row.supervisor === supervisor)
  const expired = rows.filter(r => r.closedAt && r.closedAt < cutoff && !r.callbackPending)
  const cfg = db.loadSessionConfig(supervisor)
  const checks = cfg.checks.filter(c => !c.resolvedAt || c.resolvedAt >= cutoff)
  const checkLog = cfg.checkLog.filter(c => (c.at || c.createdAt || 0) >= cutoff)
  const prunable_checks = cfg.checks.length - checks.length
  const prunable_check_logs = cfg.checkLog.length - checkLog.length
  const removed = []
  if (!dry_run) {
    for (const { sessionId } of expired) {
      if (owned(sessionId, supervisor)?.closedAt && jobs.deleteSubordinateRecord(sessionId)) removed.push(sessionId)
    }
    if (prunable_checks || prunable_check_logs) {
      await db.saveSessionConfig({ ...cfg, checks, checkLog })
      const after = db.loadSessionConfig(supervisor)
      if (after.checks.some(c => c.resolvedAt && Number(c.resolvedAt) < cutoff)) throw Error('检查单清理写入后校验失败：落盘内容与请求不一致')
    }
  }
  return { ok: true, supervisor, dry_run, older_than_days, cutoff, records_scanned: rows.length,
    open_records: rows.filter(r => !r.closedAt).length, removable: expired.length, removed_count: removed.length,
    removed, prunable_checks, prunable_check_logs, pruned_checks: dry_run ? 0 : prunable_checks,
    pruned_check_logs: dry_run ? 0 : prunable_check_logs }
}

/** 旧全局规则备份目录：<STATE_ROOT>/artifacts/，只增不删，可恢复、可看见。 */
function rulesBackupDir() {
  return path.join(db.STATE_ROOT, 'artifacts')
}

function backupGlobalRules(before, id) {
  const prevRules = [...(before.globalRules || [])]
  const prevDirective = before.directive || ''
  if (!prevRules.length && !prevDirective) return { path: '', replaced: { count: 0, rules: [], directive: '' } }
  const dir = rulesBackupDir()
  mkdirSync(dir, { recursive: true })
  const safe = String(id).replace(/[^\w.-]/g, '_').slice(0, 40)
  const file = path.join(dir, `global-rules-backup-${Date.now()}-${safe}.json`)
  const payload = { kind: 'dsh-supervisor-global-rules-backup', at: new Date().toISOString(), sessionId: String(id),
    settings: { directive: prevDirective, globalRules: prevRules, enabled: before.enabled !== false } }
  writeFileSync(file, JSON.stringify(payload, null, 2))
  return { path: file, replaced: { count: prevRules.length, rules: prevRules, directive: prevDirective } }
}

function sameList(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => String(v) === String(b[i]))
}

async function rules({ scope, rules: nextRules, directive }, id) {
  if (!['local','global'].includes(scope)) throw Error('scope 必须是 local 或 global')
  if (nextRules !== undefined && (!Array.isArray(nextRules) || nextRules.length > 50 || nextRules.some(r => typeof r !== 'string' || r.length > 2000))) throw Error('最多 50 条规则，每条最多 2000 字')
  if (directive !== undefined && (typeof directive !== 'string' || directive.length > 4000)) throw Error('指令最多 4000 字')
  if (scope === 'global') {
    // 整份替换语义保留，但旧内容先备份到 artifacts/（备份失败即抛错，绝不先覆盖）。
    const before = db.loadSettings()
    const backup = backupGlobalRules(before, id)
    // 写操作必须 await；saveSettings 的返回值不是设置快照，计数一律回读 loadSettings()。
    await db.saveSettings({ globalRules: nextRules, directive })
    const next = db.loadSettings()
    if (nextRules !== undefined && !sameList(next.globalRules, nextRules)) throw Error('全局规则写入后校验失败：落盘内容与请求不一致')
    if (typeof directive === 'string' && directive && next.directive !== directive) throw Error('全局指令写入后校验失败：落盘内容与请求不一致')
    return { ok: true, scope, rules: next.globalRules.length, directive: next.directive, backup_path: backup.path, replaced: backup.replaced }
  }
  const cfg = db.loadSessionConfig(id)
  cfg.rules = nextRules ?? cfg.rules
  cfg.directive = directive ?? cfg.directive
  await db.saveSessionConfig(cfg)
  const after = db.loadSessionConfig(id)
  if (!sameList(after.rules ?? [], cfg.rules ?? [])) throw Error('会话规则写入后校验失败：落盘内容与请求不一致')
  return { ok: true, scope, rules: (after.rules ?? []).length }
}

async function resolveCheck({ check_id, outcome, note }, id) {
  if (!db.loadRegistry().sessions[id]?.supervisor) throw Error('当前会话不是主管会话')
  if (!db.CHECK_OUTCOMES.includes(outcome)) throw Error('无效检查结果')
  const cfg = db.loadSessionConfig(id)
  const ticket = cfg.checks.find(c => c.id === check_id)
  if (!ticket) throw Error(`未找到 check_id: ${check_id}`)
  if (ticket.resolvedAt) return { ok: true, duplicate: true, check_id, outcome: ticket.outcome }
  const at = Date.now()
  cfg.checks = cfg.checks.map(c => c === ticket ? { ...c, resolvedAt: at, outcome, note: String(note ?? '').slice(0,2000) } : c)
  cfg.checkLog.push({ at, checkId: check_id, action: 'resolve', outcome })
  await db.saveSessionConfig(cfg)
  const saved = db.loadSessionConfig(id).checks.find(c => c.id === check_id)
  if (!saved?.resolvedAt) throw Error('检查单写入后校验失败：落盘内容与请求不一致')
  return { ok: true, check_id, outcome }
}

export function apply(ctx, config = {}) {
  // 启动自检报告的是「宿主兼容性」，不是运行期业务告警。写进 ctx.logger 会污染
  // 所有断言“业务告警为空”的用例（测试桩 ctx 本就缺内部服务，自检必报）。
  // 因此默认走宿主控制台；确需落插件 logger 时用 config.startupLogger 显式开启。
  runStartupCheck(ctx, config.startupLogger ?? console)
  const enqueue = inbox(ctx, config.callbackWindowMs ?? 1500)
  const rt = runtime(ctx, config, deliver)
  let seq = 0
  const starting = new Map()
  function meter(id, event) {
    const entry = rt.active.get(id) || starting.get(id)
    const budget = entry?.budget
    if (!budget || entry.controller.signal.aborted) return
    const hit = account(budget, event, Date.now())
    if (!hit) {
      if (budget.flash && event?.type === 'step/end' && budget.completed % 4 === 0 && entry.savedStep !== budget.completed) {
        entry.savedStep = budget.completed
        jobs.updateSubordinate(id, { budget })
      }
      return
    }
    const row = jobs.loadSubordinateRaw(id)
    if (!row || rt.isTerminalRecord(row)) return
    const summary = [`触发派工预算（${hit}），请求停止。已记录 ${budget.used}/${budget.tokens ?? '∞'} Token，${budget.completed}/${budget.steps ?? '∞'} 步，缺失用量 ${budget.incomplete} 次。`,
      row.resultSummary?.slice(0,600) || '尚无进展汇报。', '请主管复核现有成果，缩小问题或接手，避免原样重派。'].join('\n')
    const warn = e => ctx.logger?.warn?.(name + ' budget ' + id + ': ' + e.message)
    // publish commits the terminal record synchronously before abort settles the activation.
    publish(row, { status: 'failed', stopReason: 'budget-' + hit, summary, details: null }, 'budget-' + hit).catch(warn)
    entry.controller.abort()
    if (entry.activation) Promise.resolve().then(() => entry.activation.dispose?.()).catch(warn)
  }
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'tool/call') {
      const entry = rt.active.get(session?.id) || starting.get(session?.id)
      const { name, arguments: args } = event.data || {}
      if (!entry?.budget || !args) return
      const warning = observe(entry.budget, name, args, entry.cwd)
      if (warning) {
        const row = jobs.loadSubordinateRaw(session.id)
        if (row && !row.closedAt) {
          jobs.updateSubordinate(session.id, { budget: entry.budget })
          Promise.resolve(enqueue(row.supervisor, session.id, 'running', formatCallback({ childId: session.id, title: row.title, status: 'running', summary: warning }), { title: row.title, resultSummary: warning })).catch(e => ctx.logger?.warn?.(e.message))
        }
      }
      if (!['read','grep','glob','web_search','web_fetch','advanced_search'].includes(name)) return
      const recent = entry.recent ??= []
      const key = createHash('sha256').update(name + JSON.stringify(args)).digest('hex')
      recent.push(key)
      if (recent.length > 8) recent.shift()
      if (recent.filter(k => k === key).length >= 3) entry.budget.repeatAt = entry.budget.completed
      return
    }
    if (event?.type === 'assistant/message' || event?.type === 'step/end') meter(session?.id, event)
  })
  ctx.effect?.(() => {
    const timer = setInterval(() => {
      for (const id of [...rt.active.keys(), ...starting.keys()]) meter(id)
    }, 5000)
    timer.unref?.()
    return () => clearInterval(timer)
  })
  const release = id => {
    starting.delete(id)
    rt.active.delete(id)
    rt.clearRuntimeState(id)
    rt.forgetRecovery?.(id)
  }

  // wait_agent 等阻塞等待工具只在主管会话的 agent 作用域上禁用。
  // 不能注册到插件级 ctx：那会落进 ScopedLayers.global，把子代理的 wait_agent 一起关掉。
  const waitGuards = new Map()
  function releaseWaitGuard(sessionId) {
    const disposer = waitGuards.get(sessionId)
    if (!disposer) return
    waitGuards.delete(sessionId)
    try { disposer() } catch (error) { ctx.logger?.warn?.(`${name}: wait_agent guard 释放失败：${error.message}`) }
  }
  function installWaitGuard(parent, sessionId) {
    releaseWaitGuard(sessionId)
    try {
      const toolsService = parent?.ctx?.tools
      if (typeof toolsService?.guard !== 'function') throw Error('parent.ctx.tools.guard 不可用')
      const disposer = toolsService.guard((exec) => {
        if (String(exec?.name || '') === 'wait_agent') {
          return '主管会话禁止使用 wait_agent 等阻塞等待工具。子代理结果只等系统完成通知/回调推进；等待期间结束回合并做只读核对，不要阻塞。请改用 supervisor_status / supervisor_check_report 跟踪进度。'
        }
        return undefined
      })
      if (typeof disposer !== 'function') throw Error('tools.guard 未返回 disposer')
      waitGuards.set(sessionId, disposer)
    } catch (error) { ctx.logger?.warn?.(`${name}: wait_agent 屏蔽注册失败：${error.message}`) }
  }
  /**
   * 确保「已知是主管」的 agent 已挂 wait_agent guard。
   * DSH 重启后 registry 里的 supervisor 行还在，activate() 不会再被调用，
   * 所以 guard 必须在会话恢复的生命周期钩子上补装；已装过则跳过，避免重复注册。
   */
  function ensureWaitGuard(parent, sessionId) {
    const id = String(sessionId ?? parent?.session?.id ?? '')
    if (!id || waitGuards.has(id)) return false
    try {
      const row = db.loadRegistry().sessions[id]
      if (!row?.supervisor || row.enabled === false) return false
      installWaitGuard(parent, id)
      return waitGuards.has(id)
    } catch (error) {
      ctx.logger?.warn?.(`${name}: wait_agent guard 自动挂载失败：${error.message}`)
      return false
    }
  }
  async function activate(parent, { label, enabled = true } = {}) {
    const { id, meta } = parent.session
    if (!db.loadRegistry().sessions[id]) await db.registerSession({ sessionId: id, cwd: meta?.cwd, title: meta?.title || label })
    const row = await db.setSessionFlags(id, { supervisor: true, enabled, label })
    if(process.env.SUP_DEBUG_ACK)console.error('[activate]',JSON.stringify({id,row,isPromise:typeof row?.then==='function'}))
    if (row?.enabled === false) releaseWaitGuard(String(id))
    else installWaitGuard(parent, String(id))
    return { session_id: id, supervisor: true, ...modeState(id), label: row?.label ?? label ?? '' }
  }

  // 先原子写入终态，再尝试投递。result、显式汇报与启动失败共享同一条结算路径。
  async function publish(row, result, reason, manual = false) {
    const { sessionId: id, supervisor, task } = row
    const { status, summary, stopReason, details = null } = result
    const at = Date.now()
    const patch = { status, resultSummary: summary, stopReason, details, callbackPending: true,
      callbackFailed: false, callbackError: '', callbackFailedAt: 0, callbackAt: 0, callbackAttempts: 0 }
    const budget = (rt.active.get(id) || starting.get(id))?.budget
    if (budget) patch.budget = budget
    if (reason) Object.assign(patch, { closedAt: at, completedAt: at, closeReason: reason })
    if (manual) jobs.markReported(id, { ...patch, outcome: status, summary })
    else jobs.updateSubordinate(id, patch)
    if (reason) release(id)
    if (!manual) db.appendReport({ kind: reason === 'dispatch-failed' ? reason : 'activation-result', sessionId: id, supervisor, outcome: status, summary })
    const text = formatCallback({ childId: id, name: row.name || '', title: row.title || '', task, ...result, details, scope: row.scope, acceptance: row.acceptance })
    return deliver(id, supervisor, text, status, manual, !!reason)
  }

  async function deliver(id, supervisor, text, status, manual = false, terminal = true) {
    const limit = terminal ? Math.min(10, Math.max(1, Math.floor(Number(process.env.SUPERVISOR_CALLBACK_MAX_ATTEMPTS) || 3))) : 1
    const delay = Number(process.env.SUPERVISOR_CALLBACK_RETRY_DELAY_MS)
    let attempts = 0, delivered = false
    while (!delivered && attempts < limit) {
      if (attempts) await sleep(delay >= 0 ? Math.min(delay, 60000) : 1000)
      attempts++
      delivered = await enqueue(supervisor, id, status, text, jobs.loadSubordinateRaw(id))
    }
    if (!terminal) {
      const latest = jobs.loadSubordinateRaw(id)
      if (latest?.closedAt || latest?.status !== status) return delivered
    }
    const error = delivered ? '' : `${manual ? '汇报' : '完成回调'}投递失败：已尝试 ${attempts}/${limit} 次`
    jobs.updateSubordinate(id, { callbackAttempts: attempts, callbackPending: false, callbackFailed: !delivered,
      callbackError: error, ...(delivered ? { callbackAt: Date.now() } : { callbackFailedAt: Date.now() }) })
    if (!delivered) {
      ctx.logger?.warn?.(`${name}: ${id} ${error}`)
      db.appendReport({ kind: 'callback-failed', sessionId: id, supervisor, outcome: status, summary: error })
    }
    return delivered
  }

  async function report({ outcome, summary, details }, id) {
    const row = jobs.loadSubordinateRaw(id)
    if (!row) return { ok: false, ignored: true, reason: 'not_subordinate', message: '仅被派发的下属可以上报。请直接回复用户，无需重试。' }
    if (row.sessionId !== id) throw Error('下属登记与当前会话不匹配')
    const ack = { ok: true, child_id: id, supervisor: row.supervisor, outcome }
    if (rt.isEvictionTerminalEntry(row)) return { ...ack, ignored: true, evicted: rt.isEvictedEntry(row), evictionFailed: !rt.isEvictedEntry(row) }
    if (rt.isTerminalRecord(row)) return { ...ack, duplicate: true }
    if (!TOOL_SCHEMAS.supervisor_report.properties.outcome.enum.includes(outcome) || !summary?.trim()) throw Error('无效 outcome 或空摘要')
    const brief = summary.trim().slice(0,4000)
    if (row.status === outcome && row.resultSummary === brief && (row.details ?? null) === (details ?? null)
        && (row.callbackPending || row.callbackAt) && Date.now() - row.lastReportAt < 60000) {
      return { ...ack, duplicate: true, delivered: !!row.callbackAt }
    }
    const entry = rt.active.get(id) || starting.get(id)
    const delivery = publish(row, { status: outcome, summary: brief, details, stopReason: 'reported' }, outcome === 'done' ? 'reported-done' : null, true)
    if (entry) entry.reporting = delivery
    const delivered = await delivery
    return { ...ack, delivered }
  }

  async function dispatch(args, supervisor, parent, custom = false) {
    // 汇报协议只进入子代理提示词；登记/回调里的 task 保持干净，避免完成回调被 300 字协议刷屏。
    const cfg = db.loadSessionConfig(supervisor)
    // 自定义指派（supervisor_dispatch_custom）：不经过路由解析，显式 provider/model/reasoning_effort 原样透传。
    // 普通派工（custom=false）行为完全不变，仍严格走 resolveRoute / pick()。
    if (custom) args = resolveCustomDispatch(ctx, parent, args, cfg)
    else if (cfg.routing) args = await resolveRoute(ctx, parent, args, cfg)
    else if (args.route != null) throw Error('当前会话未配置路由，请先在主管模式中保存并启用')
    // resolveRoute 把「覆盖被忽略 / 预算被钳制」记在 route_notice；必须带到派工回执，否则调用方只看到静默覆盖。
    const routeNotice = Array.isArray(args.route_notice) ? args.route_notice.map(String) : []
    // 未启用路由模式时也允许显式指定 provider/model/reasoning_effort，不再拦截。
    const focus = focusFields(args)
    const limits = limitsFor(args)
    const task = normalizeTask(args.task), cwd = rt.normalizeDispatchCwd(args.cwd)
    const previous = args.previous_id ? owned(args.previous_id, supervisor) : null
    const prior = args.previous_id ? handoff(previous) : ''
    const flash = isFlashModel(args.model || parent.options?.model)
    const customModel = custom ? { provider: args.provider, model: args.model, reasoning_effort: args.reasoning_effort || '' } : null
    const customFields = custom ? { custom_dispatch: true, custom_model: customModel } : {}
    const key = JSON.stringify([workKey(supervisor, task, cwd, focus, args, parent), limits, args.route, args.max_depth, ...(custom ? ['custom-dispatch'] : [])])
    if (args.independent !== true) {
      for (const [id, job] of [...starting, ...rt.active]) {
        if (job.workKey !== key || job.controller.signal.aborted) continue
        if (starting.has(id) && !await job.ready) throw Error('相同派工启动失败，未复用。请核对失败回执。')
        return { ok: true, child_id: id, supervisor, name: job.name, status: 'reused', reused: true, route_notice: routeNotice, ...customFields }
      }
    }
    const label = args.label?.trim() || task.slice(0,80)
    const automatic = `worker-${randomUUID().replaceAll('-', '').slice(0,24)}`
    const childName = sanitizeName(args.name, automatic)
    // 重启后 registry 已有主管行：activate() 不会再跑，但 guard 可能尚未挂载，这里补一次。
    const supervisorRow = db.loadRegistry().sessions[supervisor]
    // 不再自动自封主管：未启用主管模式的会话必须先 supervisor_enable。
    if (!supervisorRow?.supervisor) throw Error('当前会话未启用主管模式，不能派工。请先调用 supervisor_enable 启用主管协议。')
    ensureWaitGuard(parent, supervisor)
    const childId = randomUUID(), controller = new AbortController()
    jobs.registerSubordinate({ sessionId: childId, supervisor, supervisorLabel: parent.session.meta?.title,
      title: label, task, cwd, provider: args.provider, model: args.model, ownerInstance: rt.instanceId })
    jobs.updateSubordinate(childId, { name: childName, route: args.route, limits, ...focus, previousId: args.previous_id, handoff: prior, ...(custom ? { customDispatch: true, customModel } : {}) })
    const entry = { task, workKey: key, name: childName, supervisorId: supervisor, title: label, controller, startedAt: Date.now(), seq: ++seq }
    entry.cwd = cwd || parent.session.meta?.cwd
    entry.budget = { ...limits, flash, start: entry.startedAt, used: 0, completed: 0, incomplete: 0 }
    const ready = Promise.withResolvers()
    entry.ready = ready.promise
    starting.set(childId, entry)
    const settle = async (result, reason) => {
      if (entry.reporting) await entry.reporting
      const row = jobs.loadSubordinateRaw(childId)
      if (!row || rt.isTerminalRecord(row)) return
      entry.resultSettled = true
      // 宿主重启/插件重载会让 activation.result 以 AbortError 结束；此时子代理可能仍在运行。
      // 不能按 aborted 终态关闭（会丢完成回调与 watchdog 跟踪），改记 recovering，等真正结束再补发回调。
      if (result?.status === 'aborted' && reason !== 'dispatch-failed') {
        rt.markInterrupted(row, result)
        rt.active.delete(childId)
        rt.clearRuntimeState(childId)
        return
      }
      // A normal end of the model turn does not prove the reported blocker was resolved.
      if (result.status === 'done' && ['blocked', 'stalled', 'need-approval'].includes(row.status)) {
        const close = 'reported-' + row.status
        if (!row.callbackAt || row.callbackFailed) return publish(row, { status: row.status, summary: row.resultSummary, details: row.details, stopReason: 'reported' }, close)
        const at = Date.now()
        jobs.updateSubordinate(childId, { closedAt: at, completedAt: at, closeReason: close, budget: entry.budget })
        release(childId)
        return
      }
      return publish(row, result, reason || (result.status === 'done' ? 'completed' : result.status))
    }
    const failure = error => ({ status: error?.name === 'AbortError' ? 'aborted' : 'failed', stopReason: error?.name === 'AbortError' ? 'aborted' : 'error', summary: String(error?.stack || error).slice(0,6000) })
    try {
      rememberJob(supervisor, childId)
      entry.activation = await rt.startActivationWithEviction({ provider: 'spawn', parent, childId, label, name: childName,
        prompt: [{ type: 'text', text: [buildChildPrompt(appendReportProtocol(task)), budgetPrompt(limits), focusText(focus), prior].filter(Boolean).join('\n') }], signal: controller.signal, delivery: 'caller',
        agentOptions: agentOptionsFromArgs(args, parent), agentPreset: args.agent_preset,
        maxDepth: args.max_depth ?? config.defaultMaxDepth ?? 4, ...(cwd ? { cwd } : {}) }, supervisor)
    } catch (error) {
      await settle(failure(error), 'dispatch-failed')
      throw error
    }
    finally {
      starting.delete(childId)
      ready.resolve(Boolean(entry.activation) && !controller.signal.aborted)
    }
    if (controller.signal.aborted) {
      Promise.resolve(entry.activation.result).catch(() => {})
      await entry.activation.dispose?.()
      return { ok: false, child_id: childId, status: 'stopped' }
    }
    if (!rt.isTerminalRecord(jobs.loadSubordinateRaw(childId))) rt.active.set(childId, entry)
    const finish = result => rt.active.get(childId) === entry ? settle(result) : undefined
    Promise.resolve(entry.activation.result).then(
      result => finish(formatActivationResult({ childId, task, result })), error => {
        if (error?.name !== 'AbortError') recordIssue(supervisor,'dispatch.activation',error,'ACTIVATION_FAILED')
        return finish(failure(error))
      }
    ).catch(error => ctx.logger?.warn?.(`${name}: ${childId} 结算失败 ${marker(recordIssue(supervisor,'dispatch.settle',error,'SETTLE_FAILED'))}`))
    return { ok: true, child_id: childId, name: childName, supervisor, status: 'dispatched', route_notice: routeNotice, ...customFields }
  }

  async function batch({ tasks }, id, parent) {
    if (!Array.isArray(tasks) || !tasks.length || tasks.length > 20) throw Error('tasks 必须有 1–20 项')
    const dispatched = [], failed = []
    for (const [index, item] of tasks.entries()) {
      try { dispatched.push({ index, ...await dispatch(typeof item === 'string' ? { task: item } : item, id, parent) }) }
      catch (e) { failed.push({ index, error: String(e?.message || e), debug:recordIssue(id,'tool.dispatch_batch.item',e,'DISPATCH_FAILED') }) }
    }
    return { dispatched, failed }
  }

  function status({ child_id, include_closed, limit = 50 }, supervisor) {
    function describe(row) {
      const id = row.sessionId, runtime = rt.runtimeStatus(ctx, id), closed = Boolean(row.closedAt)
      const evicted = rt.isEvictedEntry(row)
      return { ...row, budget: rt.active.get(id)?.budget ?? row.budget, child_id: id, runtime, runtimeInbox: rt.runtimeInbox(ctx,id), closed, evicted,
        evictionFailed: !evicted && rt.isEvictionTerminalEntry(row), missing: !closed && runtime === 'missing',
        callbackPending: !!row.callbackPending, callbackFailed: !!row.callbackFailed, evictionNoticeAt: row.evictionNoticeAt || 0 }
    }
    if (child_id) {
      const row = owned(child_id, supervisor)
      return row ? describe(row) : { child_id, missing: true, runtime: 'missing' }
    }
    const rows = jobs.listSubordinates().filter(r => r.supervisor === supervisor)
    const tasks = rows.filter(r => include_closed || !r.closedAt).sort((a,b) => b.dispatchedAt - a.dispatchedAt)
      .slice(0, Math.min(200, Math.max(1, limit))).map(r => {
        const { task, details, summary, ...brief } = describe(r)
        return brief
      })
    const checks = db.loadSessionConfig(supervisor).checks.filter(c => !c.resolvedAt).map(c => ({ ...c, check_id: c.id }))
    return { supervisor, ...modeState(supervisor), tasks, checks, pending: rows.filter(r => !r.closedAt).length }
  }

  async function cancel({ child_id }, supervisor) {
    const row = child_id && owned(child_id, supervisor)
    if (!row) throw Error('未找到可取消的在途派发')
    const ack = { ok: true, child_id, status: row.status }
    if (rt.isEvictionTerminalEntry(row)) return { ...ack, alreadyEvicted: true, evictionFailed: !rt.isEvictedEntry(row) }
    if (rt.isTerminalRecord(row)) return { ...ack, duplicate: true }
    const entry = rt.active.get(child_id)
    const found = entry ? null : ctx.agents.get(child_id)
    const agent = found?.cancel ? found : found?.agent
    if (!entry && typeof agent?.cancel !== 'function') throw Error('未找到可取消的在途派发')
    release(child_id)
    const at = Date.now()
    jobs.updateSubordinate(child_id, { closedAt: at, completedAt: at, status: 'canceled', closeReason: 'canceled', stopReason: 'aborted', callbackPending: false })
    if (entry) {
      entry.controller.abort()
      await entry.activation.dispose?.()
    } else await agent.cancel()
    return { ...ack, status: 'canceled' }
  }

  /** 取一个 Cordis 服务；测试替身没有 ctx.get 时回退到同名属性。 */
  function service(name) {
    try {
      if (typeof ctx.get === 'function') return ctx.get(name)
    } catch { /* 服务未挂载 */ }
    return ctx[name]
  }

  /** 会话当前是否“活着”：Agent 注册表或 Session store 任一持有它都算 running（保守）。 */
  function isLiveSession(id) {
    const key = String(id)
    try {
      if (ctx.agents?.get?.(key)) return true
    } catch { /* 忽略 */ }
    try {
      if (service('sessions')?.get?.(key)) return true
    } catch { /* 忽略 */ }
    return false
  }

  function envProtectedIds() {
    return String(process.env.SUPERVISOR_ARCHIVE_PROTECTED || '')
      .split(',').map(s => s.trim()).filter(Boolean)
  }

  async function archiveSessions({ dry_run, name_pattern, limit, only_inactive }, id, parent) {
    const registry = service('workspaceRegistry')
    if (!registry || typeof registry.archiveSession !== 'function') {
      throw Error('workspaceRegistry.archiveSession 不可用（需要 @deepseek-ai/dsh-workspace）')
    }
    if (typeof ctx.subagents?.rootOf !== 'function' || typeof ctx.subagents?.listDescendants !== 'function') {
      throw Error('ctx.subagents.rootOf / listDescendants 不可用')
    }
    const root = ctx.subagents.rootOf(parent)
    const rootId = String(root?.id || '')
    if (!rootId) throw Error('无法解析 subagent 树根')
    const rows = await ctx.subagents.listDescendants(rootId)
    const enriched = await withCreatedAt(ctx, rows)
    const liveIds = enriched.filter(row => isLiveSession(row?.id)).map(row => String(row.id))
    const plan = planArchive(enriched, {
      rootId,
      callerId: String(id),
      protectedIds: [...PROTECTED_SESSION_IDS, ...envProtectedIds()],
      archivedIds: Array.from(registry.archivedSessionIds || [], String),
      liveIds,
      namePattern: name_pattern,
      onlyInactive: only_inactive !== false,
      limit,
    })
    const result = await runArchive({
      plan,
      dryRun: dry_run !== false,
      supervisor: String(id),
      rootId,
      // 绝不传 stopActivity：活动会话必须被拒绝，而不是被我们悄悄停掉。
      archiveOne: sessionId => registry.archiveSession(sessionId),
      stillRunning: isLiveSession,
    })

    // 归档只写归档标记，绝不改写会话日志（supervisor_purge 功能已整体移除）。
    return { ok: true, supervisor: String(id), root: rootId, ...result }
  }

  async function unarchiveSessions({ backup_path, session_ids, dry_run }, id) {
    const registry = service('workspaceRegistry')
    if (!registry || typeof registry.unarchiveSession !== 'function') {
      throw Error('workspaceRegistry.unarchiveSession 不可用（需要 @deepseek-ai/dsh-workspace）')
    }
    let targets = []
    if (backup_path) {
      const file = path.resolve(String(backup_path))
      if (path.dirname(file) !== path.resolve(backupRoot())) {
        throw Error(`backup_path 必须位于 ${backupRoot()} 下`)
      }
      const payload = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(payload?.sessions)) throw Error('备份文件缺少 sessions 数组')
      targets = payload.sessions.map(row => ({ id: String(row.id), name: String(row.name || row.id) }))
    } else if (Array.isArray(session_ids) && session_ids.length) {
      targets = session_ids.map(s => ({ id: String(s), name: String(s) }))
    } else {
      throw Error('必须提供 backup_path 或 session_ids')
    }
    const result = { ok: true, supervisor: String(id), dry_run: dry_run !== false, backup_path: backup_path || null,
      requested: targets.length, restored: [], failed: [] }
    if (result.dry_run) {
      result.would_restore = targets
      return result
    }
    for (const row of targets) {
      try {
        await registry.unarchiveSession(row.id)
        result.restored.push(row)
      } catch (error) {
        result.failed.push({ id: row.id, name: row.name, reason: String(error?.message || error).slice(0, 500) })
      }
    }
    return result
  }

  installMode(ctx, activate)
  const tools = {
    enable: ['启用或停用本会话主管协议。', (args, id, parent) => activate(parent,args)],
    dispatch: ['派发单一目标，填写 scope 与 acceptance。完成后自动回调。scope/acceptance 不设字数上限，但请写得简短：只列关键事实与位置，不要长篇复述。', dispatch],
    dispatch_batch: ['批量派发，逐项返回成功或失败。scope/acceptance 不设字数上限，但请写得简短：只列关键事实与位置，不要长篇复述。', batch],
    dispatch_custom: ['自定义指派：不经路由解析，必须显式给出 provider 与 model，可加 reasoning_effort 与预算；仅在路由绑定的模型预设不可用或额度耗尽时由主管显式使用。插件不会自动回退或静默切换模型。', (args, id, parent) => dispatch(args, id, parent, true)],
    status: ['查询本主管的派发和未关闭检查单；指定 child_id 查看详情。', status],
    review: ['主管核对已提交结果后记录证据，accepted 通过，revise 仅记录缺口，不自动重派。证据不设字数上限，但请写得简短：只列关键事实与位置，不要长篇复述。', (args, id) => reviewJob(owned(args.child_id, id), args)],
    report: ['仅供被派发的下属向上级汇报。done 终结派发。主管向用户汇报请直接回复。', report],
    check_report: ['逐张关闭 watchdog 检查单。', resolveCheck],
    set_rules: ['设置本会话或全局规则。禁止写入密钥、令牌或口令。', rules],
    cancel: ['取消本主管名下的在途派发。', cancel],
    cleanup: ['删除本主管过期已关闭记录、已解决检查单及过期日志。默认保留 7 天。', cleanup],
    archive: ['批量归档子代理会话（只写归档标记，绝不删除）。归档不再改写任何会话日志，也不清理面板行（supervisor_purge 已移除）。默认 dry_run=true。绝不归档 running / root / 当前会话 / 受保护会话。', archiveSessions],
    unarchive: ['回滚 supervisor_archive：按备份文件或 id 列表取消归档。默认 dry_run=true。', unarchiveSessions],
  }
  // ── 记忆模块（移植自 dsh-session-memory）：工具名/参数/输出/策略语义与原实现一致 ──
  // 差异只有两处：① 写 API 是 async，必须 await；② dataDir 走 resolveDataDir（默认 ~/.dsh/session-memory 或 $DSH_HOME/session-memory，磁盘格式零改动）。
  // 工具通过 scope.tools.register 全局注册：主管会话、普通会话、下属子代理会话一律可见可调用，不做任何按会话的可见性门。
  const memoryConfig = config.memory ?? {}
  const memorySettings = {
    dataDir: resolveDataDir(memoryConfig),
    maxEntriesPerScope: memoryConfig.maxEntriesPerScope ?? 100,
    maxCharsPerEntry: memoryConfig.maxCharsPerEntry ?? 1000,
    maxPromptChars: memoryConfig.maxPromptChars ?? 6000,
    globalRequiresExplicitRequest: memoryConfig.globalRequiresExplicitRequest !== false,
  }
  const memoryStore = new SessionMemoryStore(memorySettings)

  /** 所有会话的系统提示里注入记忆规则与当前记忆；没有会话 id 时返回空串（工具本身仍全局可见）。 */
  const memorySectionText = sessionId => {
    const id = String(sessionId ?? '')
    if (!id) return ''
    try {
      return renderMemorySection(memoryStore, id, memorySettings)
    } catch (error) {
      const message = error?.message ?? String(error)
      ctx.logger?.warn?.(`${name}: 记忆小节渲染失败：${message}`)
      return `${POLICY_TEXT}\n\n(Memory store unavailable: ${message})`
    }
  }

  const MEMORY_ENTRY_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string' },
      scope: { type: 'string', enum: ['session', 'global'] },
      content: { type: 'string' },
      createdAt: { type: 'integer' },
      updatedAt: { type: 'integer' },
    },
    required: ['id', 'scope', 'content', 'createdAt', 'updatedAt'],
  }
  const memoryScopeParam = description => ({ type: 'string', enum: ['session', 'global'], description })
  const memoryAllScopeParam = { type: 'string', enum: ['session', 'global', 'all'], description: 'Which memories to use; default all.' }
  const memoryTextResult = text => [{ type: 'text', text }]
  const memoryAgentOf = exec => {
    const agent = exec?.agent
    if (!agent?.session?.id) throw Error('memory tools require an owning agent session')
    return agent
  }
  const memoryTools = {
    memory_add: {
      name: 'memory_add',
      description:
        'Store a durable memory. Defaults to the current session (scope="session"). Use scope="global" ONLY when the user explicitly says "记入全局记忆" or "global memory" in the current request; never infer it.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          content: { type: 'string', description: "Memory text to store, in the user's language." },
          scope: memoryScopeParam(
            'session = this conversation only (default); global = all sessions (requires explicit user request).',
          ),
          confirm_global: {
            type: 'boolean',
            description: 'Set true only when the current user request explicitly asks to store this in global memory.',
          },
        },
      },
      output: {
        schema: MEMORY_ENTRY_SCHEMA,
        render(args, value) {
          return memoryTextResult(
            `已写入${value.scope === 'global' ? '全局' : '会话'}记忆（${value.id.slice(0, 8)}）：${value.content}`,
          )
        },
      },
      async execute(args = {}, exec) {
        const agent = memoryAgentOf(exec)
        const scope = args.scope ?? 'session'
        assertGlobalScope(agent.session, { scope, confirm_global: args.confirm_global }, memorySettings)
        const entry = await memoryStore.add(scope, String(agent.session.id), args.content)
        return { ...entry, scope }
      },
    },
    memory_list: {
      name: 'memory_list',
      description: 'List memories visible to this session: its own session memories plus global memories.',
      parameters: { type: 'object', additionalProperties: false, properties: { scope: memoryAllScopeParam } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['scope', 'entries'],
          properties: { scope: { type: 'string' }, entries: { type: 'array', items: MEMORY_ENTRY_SCHEMA } },
        },
        render(args, value) {
          if (value.entries.length === 0) return memoryTextResult('没有记忆。')
          return memoryTextResult(
            value.entries.map(entry => `- [${entry.id.slice(0, 8)}] (${entry.scope}) ${entry.content}`).join('\n'),
          )
        },
      },
      async execute(args = {}, exec) {
        const agent = memoryAgentOf(exec)
        const scope = args.scope ?? 'all'
        return { scope, entries: listScoped(memoryStore, scope, String(agent.session.id)) }
      },
    },
    memory_search: {
      name: 'memory_search',
      description: 'Search session and/or global memories by case-insensitive substring.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Text to search for.' },
          scope: memoryAllScopeParam,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['query', 'entries'],
          properties: { query: { type: 'string' }, entries: { type: 'array', items: MEMORY_ENTRY_SCHEMA } },
        },
        render(args, value) {
          if (value.entries.length === 0) return memoryTextResult('没有匹配的记忆。')
          return memoryTextResult(
            value.entries.map(entry => `- [${entry.id.slice(0, 8)}] (${entry.scope}) ${entry.content}`).join('\n'),
          )
        },
      },
      async execute(args = {}, exec) {
        const agent = memoryAgentOf(exec)
        const scope = args.scope ?? 'all'
        const sessionId = String(agent.session.id)
        const decorate = (entry, entryScope) => ({ ...entry, scope: entryScope })
        if (scope === 'all') {
          return {
            query: args.query,
            entries: [
              ...memoryStore.search('global', sessionId, args.query).map(entry => decorate(entry, 'global')),
              ...memoryStore.search('session', sessionId, args.query).map(entry => decorate(entry, 'session')),
            ],
          }
        }
        return {
          query: args.query,
          entries: memoryStore.search(scope, sessionId, args.query).map(entry => decorate(entry, scope)),
        }
      },
    },
    memory_update: {
      name: 'memory_update',
      description:
        'Update an existing memory by id or 8-character id prefix. Defaults to the current session; global requires the same explicit user request as memory_add.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'content'],
        properties: {
          id: { type: 'string', description: 'Full id or unique id prefix.' },
          content: { type: 'string', description: 'New memory text.' },
          scope: memoryScopeParam('session (default) or global.'),
          confirm_global: { type: 'boolean', description: 'Set true only for an explicitly user-approved global update.' },
        },
      },
      output: {
        schema: MEMORY_ENTRY_SCHEMA,
        render(args, value) {
          return memoryTextResult(
            `已更新${value.scope === 'global' ? '全局' : '会话'}记忆（${value.id.slice(0, 8)}）：${value.content}`,
          )
        },
      },
      async execute(args = {}, exec) {
        const agent = memoryAgentOf(exec)
        const scope = args.scope ?? 'session'
        assertGlobalScope(agent.session, { scope, confirm_global: args.confirm_global }, memorySettings)
        const entry = await memoryStore.update(scope, String(agent.session.id), args.id, args.content)
        return { ...entry, scope }
      },
    },
    memory_remove: {
      name: 'memory_remove',
      description:
        'Delete an existing memory by id or unique id prefix. Defaults to the current session; global requires the same explicit user request as memory_add.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Full id or unique id prefix.' },
          scope: memoryScopeParam('session (default) or global.'),
          confirm_global: {
            type: 'boolean',
            description: 'Set true only for an explicitly user-approved global deletion.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['removed'],
          properties: { removed: MEMORY_ENTRY_SCHEMA },
        },
        render(args, value) {
          return memoryTextResult(`已删除记忆（${value.removed.id.slice(0, 8)}）：${value.removed.content}`)
        },
      },
      async execute(args = {}, exec) {
        const agent = memoryAgentOf(exec)
        const scope = args.scope ?? 'session'
        assertGlobalScope(agent.session, { scope, confirm_global: args.confirm_global }, memorySettings)
        const removed = await memoryStore.remove(scope, String(agent.session.id), args.id)
        return { removed: { ...removed, scope } }
      },
    },
  }

  ctx.inject(['systemPrompt'], scope => {
    // 记忆小节必须先注册：下面主管协议小节是 return 出去的，写在它后面的代码不会执行。
    try {
      // 记忆小节：所有会话都拿到内容（规则文本 + 当前记忆）；小节名单独取名，避免与宿主 dsh-session-memory 的小节重名。
      scope.systemPrompt.section({ name: 'supervisor-session-memory', order: 3200, interpolate: false,
        text: context => memorySectionText(context?.agent?.session?.id) })
    } catch (error) { ctx.logger?.warn?.(`${name}: 记忆小节注入注册失败：${error.message}`) }
    try {
      return scope.systemPrompt.section({ name, order: 3150, interpolate: false, text: context => {
        const id = context?.agent?.session?.id
        return protocol(ctx, context, (rt.active.get(id) || starting.get(id))?.budget)
      } })
    } catch (error) { ctx.logger?.warn?.(`${name}: 注入注册失败：${error.message}`) }
  })
  ctx.inject(['tools'], scope => {
    // 记忆工具全局注册，注册方式与原插件 dsh-session-memory 完全一致（scope.tools.register）：
    // 主管会话、普通会话、下属子代理会话一律可见可调用；不做任何按会话的可见性门，execute 里也不再判身份。
    try {
      for (const definition of Object.values(memoryTools)) scope.tools.register(definition)
    } catch (error) { ctx.logger?.warn?.(`${name}: 记忆工具注册失败：${error.message}`) }
    for (const [key, [description, run]] of Object.entries(tools)) {
      const tool = `supervisor_${key}`
      const definition = { name: tool, description, parameters: TOOL_SCHEMAS[tool],
        output: { schema: { type: 'object', additionalProperties: true }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value,null,2) }] },
        async execute(args = {}, exec) {
          const parent = exec?.agent, id = parent?.session?.id
          try {
            if (!id) throw Error('缺少 agent.session.id')
            // 调用期鉴权：注册期拿不到调用会话身份，execute 里的 exec.agent.session.id 才是可信来源。
            if (key !== 'report') authorize(String(id), key)
            return await run(args, String(id), parent)
          } catch (error) {
            const issue = recordIssue(id, 'tool.'+key, error, 'TOOL_FAILED')
            throw Object.assign(new Error(`${error?.message ?? error} ${marker(issue)}`, {cause:error}), {code:error?.code, debug:issue})
          }
        } }
      if (key === 'report' && scope.tools.include) {
        // Query the viewing agent, not its parent. Dispatch can precede agent creation.
        const visible = agent => {
          const id = agent?.session?.id
          // 读原始登记（含已关闭）：首轮 done 汇报已写 closedAt，续聊轮次若用 loadSubordinate
          // 会得到 null，工具从列表消失，宿主报 unknown tool。重复汇报由 report() 回 duplicate，不重复回调。
          return !!id && jobs.loadSubordinateRaw(String(id))?.sessionId === String(id)
        }
        scope.tools.include({
          get: (name, agent) => name === tool && visible(agent) ? definition : undefined,
          getAll: agent => visible(agent) ? [definition] : [],
        })
      } else scope.tools.register(definition)
    }
    try {
      scope.tools.guard?.((exec) => {
        const tool = String(exec?.name || '')
        if (tool === 'orchestrator_handoff' || tool === 'orchestrator_handback' || tool === 'team_delegate') {
          return '主管会话已屏蔽 Jin-Ultra 团队编排：orchestrator_handoff / teamTasks 不可用。请改用 supervisor_dispatch 或 supervisor_dispatch_batch 派工，需要并行就分批派发。'
        }
        return undefined
      })
    } catch (error) { ctx.logger?.warn?.(`${name}: 团队编排屏蔽注册失败：${error.message}`) }
  })
  // DSH 重启后会话以 resume 方式恢复，不会再次走 activate()；agent/created 在 agent
  // 发布/首个回合之前触发，是补装 guard 的会话装载钩子（子代理也会触发，但 registry
  // 里没有 supervisor 行，ensureWaitGuard 会直接返回）。apply 时再扫一遍已存活 agent，
  // 覆盖插件晚于会话恢复加载的情况。
  const ensureAgentWaitGuard = (agent) => {
    const id = String(agent?.session?.id || agent?.id || '')
    if (id) ensureWaitGuard(agent, id)
  }
  ctx.on('agent/created', ({ agent } = {}) => ensureAgentWaitGuard(agent))
  try {
    for (const agent of ctx.agents?.list?.() || []) ensureAgentWaitGuard(agent)
  } catch (error) { ctx.logger?.warn?.(`${name}: 已存活 agent 扫描失败：${error.message}`) }
  // 会话销毁时释放本地 disposer 引用；guard 自身的 Cordis effect 也会随 agent 作用域回收。
  ctx.on('agent/disposed', ({ agent } = {}) => {
    const id = String(agent?.session?.id || agent?.id || '')
    if (id) releaseWaitGuard(id)
  })
  // 主管自干护栏：监听 session/event（turn/start、user/message、tool/call）统计单回合直接编辑的文件数。
  installSelfWorkGuard(ctx)
  if (config.watch !== false) ctx.effect(() => startWatchLoop(ctx), `${name}.watch-loop`)
}
