// Async observer. Two modes:
//  - host mode: `startWatchLoop(ctx)` installs an in-process timer that runs for the
//    lifetime of the plugin (unref'd); only the returned disposer clears it.
//  - CLI mode: `node src/watch-loop.mjs --once` scans once and exits immediately.
import { loadRegistry, loadSessionConfig, saveSessionConfig, STATE_ROOT, listReports } from './store.mjs'
import { pendingFor, listSubordinates } from './subordinates.mjs'
import { planChecks, nextWakeAt, renderCheckRequest } from './watchdog.mjs'
import { deliverToAgent } from './notify.mjs'

export function watchTickMs() {
  const n = Number(process.env.SUPERVISOR_WATCH_TICK_MS)
  return Number.isFinite(n) && n > 0 ? n : 15000
}

/** One pure scan over every supervisor session. Returns the plan for all supervisors. */
export function scanOnce(now = Date.now()) {
  const reg = loadRegistry()
  const supervisors = Object.values(reg.sessions || {}).filter(s => s.supervisor === true && s.enabled !== false)
  const plans = []
  for (const sup of supervisors) {
    const cfg = loadSessionConfig(sup.sessionId)
    if (cfg.enabled === false) continue
    const pending = pendingFor(sup.sessionId)
    if (!pending.length && !cfg.checks.some(c => !c.resolvedAt)) continue
    const plan = planChecks({ checks: cfg.checks || [], pending, now })
    plans.push({ supervisor: sup.sessionId, pending, plan })
  }
  const actionable = plans.filter(p => p.plan.issue.length > 0)
  const waiting = plans.filter(p => Number.isFinite(nextWakeAt(p.pending, p.plan.checks, now)))
  return {
    at: now,
    plans,
    actionable,
    waiting,
    idle: actionable.length === 0 && waiting.length === 0,
  }
}

function applyPlan(entry, now) {
  const cfg = loadSessionConfig(entry.supervisor)
  const merged = new Map()
  for (const c of [...(cfg.checks || []), ...entry.plan.checks]) merged.set(c.id, c)
  cfg.checks = [...merged.values()]
  if (entry.plan.logs.length) cfg.checkLog = [...(cfg.checkLog || []), ...entry.plan.logs]
  saveSessionConfig(cfg)
  return entry.plan
}

/** 计划里是否有必须落盘的变化：新发/重发提醒，或自动关闭不再需要处理的检查单。 */
function planChanged(plan) {
  return plan.issue.length > 0 || plan.remaining.length > 0 || plan.logs.some(l => l.action === 'auto-resolve')
}

/**
 * Host-mode observer. 常驻运行：即使当前没有待办也不停止，只有返回的 disposer 会清掉定时器。
 */
export function startWatchLoop(ctx) {
  const tickMs = watchTickMs()
  let timer = null
  let stopped = false
  let busy = false

  const stop = () => {
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  const tick = () => {
    if (busy || stopped) return
    busy = true
    try {
      const scan = scanOnce()
      // 自动关闭可能没有新提醒要投递，但必须落盘；否则同一张僵尸单每轮都会被“重新发现”。
      for (const entry of scan.plans) {
        if (!planChanged(entry.plan)) continue
        const plan = applyPlan(entry, scan.at)
        if (!plan.issue.length) continue
        const text = renderCheckRequest(plan.issue, plan.remaining, scan.at)
        Promise.resolve(deliverToAgent(ctx, entry.supervisor, text)).then(ok => {
          if (!ok) ctx.logger?.warn?.('dsh-supervisor: 检查单提醒投递失败 ' + entry.supervisor)
        })
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-supervisor: watch tick failed: ${error?.message ?? String(error)}`)
    } finally {
      busy = false
    }
  }

  timer = setInterval(tick, tickMs)
  if (timer.unref) timer.unref()
  tick()
  return stop
}

/** CLI: one scan, print a JSON summary, exit. Never keeps a timer alive. */
export function runOnceCli() {
  const scan = scanOnce()
  const summary = {
    at: new Date(scan.at).toISOString(),
    supervisors: scan.plans.length,
    actionable: scan.actionable.length,
    waiting: scan.waiting.length,
    idle: scan.idle,
    stateRoot: STATE_ROOT,
    details: scan.plans.map(p => ({
      supervisor: p.supervisor,
      pending: p.pending.length,
      issued: p.plan.issue.map(t => ({ id: t.id, subordinate: t.subordinate, attempts: t.attempts })),
      remaining: p.plan.remaining.length,
      autoResolved: p.plan.checks.filter(c => c.autoResolved).map(c => ({ id: c.id, subordinate: c.subordinate, attempts: c.attempts, outcome: c.outcome, reason: c.resolveReason })),
    })),
  }
  if (scan.idle) {
    process.stdout.write('idle: no pending dispatches\n')
    process.stdout.write(`${JSON.stringify(summary)}\n`)
    return 0
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`)
  return 0
}

const invokedDirectly = (() => {
  try {
    const entry = process.argv[1] || ''
    return /watch-loop\.mjs$/.test(entry)
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  const once = process.argv.includes('--once')
  if (once) {
    process.exit(runOnceCli())
  } else {
    // Non --once CLI usage is deliberately not a daemon: print status and exit.
    process.stdout.write('watch-loop: use --once (host mode runs inside the plugin); exiting\n')
    process.exit(runOnceCli())
  }
}
