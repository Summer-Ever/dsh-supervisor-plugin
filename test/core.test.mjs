import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const root = fileURLToPath(new URL('.', import.meta.url))
const home = mkdtempSync(path.join(root, 'sandbox-'))
process.env.SUPERVISOR_HOME = home
process.env.SUPERVISOR_CALLBACK_MAX_ATTEMPTS = '3'
process.env.SUPERVISOR_CALLBACK_RETRY_DELAY_MS = '1'
process.env.SUPERVISOR_DELEGATION_TIMEOUT_MS = '500'
process.env.SUPERVISOR_MAX_CHECK_ATTEMPTS = '3'
process.env.SUPERVISOR_RECOVERY_SETTLE_DELAY_MS = '0'
after(() => {
  assert.equal(path.dirname(home), path.resolve(root))
  assert.match(path.basename(home), /^sandbox-\w{6}$/)
  rmSync(home, { recursive: true })
})
const { apply } = await import('../index.js')
const db = await import('../src/store.mjs')
const jobs = await import('../src/subordinates.mjs')
const { scanOnce, startWatchLoop } = await import('../src/watch-loop.mjs')
const { formatCallback } = await import('../src/notify.mjs')
// 夹具身份准备（仅会话身份，不改任何断言）：下列用例直接调用管理类工具，
// 按新的调用者授权守卫要求，先在登记表里为它们备好主管身份。
async function prepareSupervisorIdentity(sessionId) {
  await db.registerSession({ sessionId, cwd: '', title: `夹具主管 ${sessionId}` })
  await db.setSessionFlags(sessionId, { supervisor: true, enabled: true })
}
for (const id of ['names', 'receipt', 'offline', 'legacy']) await prepareSupervisorIdentity(id)
function fixture(id, overrides = {}, prepare) {
  const tools = {}, warnings = [], messages = [], specs = [], handlers = new Map()
  let section
  const context = id => ({ agent: { session: { id }, ctx: { tools: { guard: () => () => {} } } } })
  const ctx = {
    inject(_, use) { use(ctx) }, logger: { warn: w => warnings.push(w) },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    emit(event, payload) { for (const fn of handlers.get(event) || []) fn(payload) },
    tools: { register(t) { tools[t.name] = t } }, systemPrompt: { section(s) { section = s } },
    agents: { get: key => key === id ? { followup: m => messages.push(m) } : null },
    subagents: { startActivation(spec) {
      if (specs.some(s => s.name === spec.name)) throw Error('duplicate name')
      specs.push(spec)
      return { result: new Promise(() => {}) }
    } }, ...overrides,
  }
  if (prepare) prepare()
  apply(ctx, { watch: false })
  const call = (key, args = {}, who = id) => tools[`supervisor_${key}`].execute(args, context(who))
  return { tools, warnings, messages, specs, ctx, handlers, section, call, prompt: (who = id) => section.text(context(who)) }
}

test('十三工具、主管与下属协议、全局和局部规则、停用隔离', async () => {
  const f = fixture('a')
  assert.equal(Object.keys(f.tools).length, 17)
  assert.equal(f.prompt(), '')
  await f.call('enable')
  await f.call('set_rules', { scope: 'global', rules: ['全局条目'] })
  await f.call('set_rules', { scope: 'local', rules: ['本地条目'], directive: '本地指令' })
  for (const term of ['全局条目','本地条目','本地指令','supervisor_dispatch']) assert.ok(f.prompt().includes(term))
  const { child_id } = await f.call('dispatch', { task: '隔离验证' })
  // 协议只追加到子代理提示词；登记/回调里的 task 保持干净（见 docs/REPORT-PROTOCOL.md）。
  assert.match(f.specs.at(-1).prompt[0].text, /【汇报协议】/)
  assert.equal(jobs.loadSubordinateRaw(child_id).task, '隔离验证')
  assert.match(f.prompt(child_id), /supervisor_report/)
  assert.doesNotMatch(f.prompt(child_id), /本地条目/)
  await f.call('enable', { enabled: false })
  assert.equal(f.prompt(), '')
  assert.deepEqual(f.warnings, [])
})

test('上报只对派发下属可见，主管旧调用无副作用', async () => {
  let registry
  const tools = {}
  const f = fixture('lead-test', { tools: { register(t) { tools[t.name] = t }, include(r) { registry = r } } })
  const agent = id => ({ session: { id } })
  const lead = agent('lead-test')
  await tools.supervisor_enable.execute({}, { agent: lead })
  const { child_id } = await tools.supervisor_dispatch.execute({ task: '角色验证' }, { agent: lead })
  assert.deepEqual(registry.getAll(lead), [])
  assert.equal(registry.get('supervisor_report', lead), undefined)
  const child = agent(child_id)
  const report = registry.get('supervisor_report', child)
  assert.equal(registry.getAll(child)[0], report)
  const args = { outcome: 'running', summary: '测试' }
  assert.equal((await report.execute(args, { agent: lead })).reason, 'not_subordinate')
  assert.equal(f.messages.length, 0)
  assert.equal((await report.execute(args, { agent: child })).child_id, child_id)
  assert.equal(f.messages.length, 1)
})

test('注入上下文和注册故障均告警，不破坏工具注册', () => {
  const f = fixture('warn')
  assert.equal(f.section.text({}), '')
  assert.match(f.warnings[0], /注入失败/)
  const broken = fixture('broken', { systemPrompt: { section() { throw Error('unsupported') } } })
  assert.match(broken.warnings[0], /注入注册失败.*unsupported/)
  assert.equal(Object.keys(broken.tools).length, 17)
})

test('匿名连续和批量派发：相同中文任务与标签不重名，保留显式名称', async () => {
  const f = fixture('names'), task = { task: '测试', label: '验证', independent: true }
  await f.call('dispatch', task)
  await f.call('dispatch', task)
  const { failed } = await f.call('dispatch_batch', { tasks: [task, task, task, { ...task, name: 'chosen' }] })
  assert.deepEqual(failed, [])
  assert.equal(new Set(f.specs.map(s => s.name)).size, 6)
  for (const spec of f.specs) assert.match(spec.name, /^[a-z][a-z0-9-]{0,31}$/)
  assert.equal(f.specs.at(-1).name, 'chosen')
})

test('单条回调：两行预览不混入 details，摘要上限不变，原文含建议', async () => {
  const f = fixture('receipt')
  const { child_id } = await f.call('dispatch', { task: '验证\n输入' })
  const details = '证据行1\n证据行2'
  await f.call('report', { outcome: 'done', summary: '通过\n附注', details }, child_id)
  assert.equal(f.messages.length, 1)
  const [msg] = f.messages, text = msg.content[0].text
  assert.equal(msg.source.kind, 'supervisor-callback')
  assert.match(text, /^<supervisor-callback>\n下属会话：.*\n状态：done/)
  assert.deepEqual(text.split('\n').filter(x => /^(任务|结果摘要)：/.test(x)), ['任务：验证 输入', '结果摘要：通过'])
  assert.match(text, /## details\n证据行1\n证据行2\n## 建议动作\n.+\n<\/supervisor-callback>$/)
  assert.equal((await f.call('status', { child_id })).details, details)
  assert.equal(formatCallback({ childId: 'x', summary: 'a'.repeat(7000) }).match(/结果摘要：(a+)/)[1].length, 6000)
})

test('显式 done 和启动失败遇异步拒绝：三次耗尽后退出待投递列表', async () => {
  let attempts = 0
  const agents = { get: () => ({ async followup() { attempts++; throw Error('offline') } }) }
  const f = fixture('offline', { agents })
  const { child_id } = await f.call('dispatch', { task: '断线' })
  await f.call('report', { outcome: 'done', summary: '完成' }, child_id)
  await assert.rejects(f.call('dispatch', { task: '重复', name: f.specs[0].name }), /duplicate/)
  assert.equal(attempts, 6)
  const { tasks } = await f.call('status', { include_closed: true })
  assert.equal(tasks.length, 2)
  for (const row of tasks) {
    assert.equal(row.callbackAttempts, 3)
    assert.equal(row.callbackPending, false)
    assert.equal(row.callbackFailed, true)
    assert.match(row.callbackError, /投递失败/)
  }
  assert.deepEqual(jobs.pendingFor('offline'), [])
  assert.deepEqual((await f.call('status')).tasks, [])
})

test('watchdog 到期提醒，任务终结不代替逐单回报，未决单收敛不再重发', async () => {
  const f = fixture('watch')
  await f.call('enable')
  for (const sessionId of ['old1','old2']) jobs.registerSubordinate({ sessionId, supervisor: 'watch', dispatchedAt: Date.now() - 5000 })
  startWatchLoop(f.ctx)()
  assert.match(f.messages[0].content[0].text, /逐张回报/)
  const { checks } = await f.call('status')
  assert.equal(checks.length, 2)
  const next = () => scanOnce(Date.now() + 5000).actionable.find(p => p.supervisor === 'watch')
  // 下属仍开放时，到期的未决单继续提醒（缺陷 B 之外要保留的行为）。
  assert.deepEqual(next().plan.issue.map(c => c.id), checks.map(c => c.check_id))
  for (const c of checks) jobs.closeSubordinate(c.subordinate)
  const close = c => f.call('check_report', { check_id: c.check_id, outcome: 'done' })
  await close(checks[0])
  assert.equal((await close(checks[0])).duplicate, true)
  // 对应下属已关闭：host tick 应自动 resolve 未决单并落盘，而不是再重发。
  startWatchLoop(f.ctx)()
  const stored = db.loadSessionConfig('watch')
  const zombie = stored.checks.find(c => c.id === checks[1].check_id)
  assert.ok(zombie.resolvedAt > 0)
  assert.equal(zombie.outcome, 'abandoned')
  assert.equal(zombie.autoResolved, true)
  assert.ok(stored.checkLog.some(l => l.checkId === checks[1].check_id && l.action === 'auto-resolve'))
  assert.equal((await f.call('status')).checks.length, 0)
  assert.equal((await close(checks[1])).duplicate, true)
  assert.equal(next(), undefined)
  assert.equal(scanOnce(Date.now() + 3600_000).actionable.some(p => p.supervisor === 'watch'), false)
})

test('历史 closedAt + callbackPending 不回到默认列表，检查单超限不丢未决项', async () => {
  const f = fixture('legacy')
  jobs.registerSubordinate({ sessionId: 'historical', supervisor: 'legacy' })
  jobs.updateSubordinate('historical', { closedAt: 1, callbackPending: true })
  assert.deepEqual((await f.call('status')).tasks, [])
  const cfg = db.loadSessionConfig('legacy')
  cfg.checks = Array.from({ length: 501 }, (_,i) => ({ id: `check-${i}`, resolvedAt: 0 }))
  db.saveSessionConfig(cfg)
  assert.equal((await f.call('status')).checks.length, 501)
})

test('重启恢复：running 遗留行不标 aborted，disposed 后补发 recovered 回调', async () => {
  const live = new Set(['live-child', 'wrong-abort'])
  const prepare = () => {
    const old = Date.now() - 10_000
    for (const sessionId of ['live-child', 'dead-child']) {
      jobs.registerSubordinate({ sessionId, supervisor: 'restart', dispatchedAt: old })
      jobs.updateSubordinate(sessionId, { status: 'running' })
    }
    // 上一进程重启时被误标 aborted、但子代理仍在跑的历史行。
    jobs.registerSubordinate({ sessionId: 'wrong-abort', supervisor: 'restart', dispatchedAt: old })
    jobs.updateSubordinate('wrong-abort', { status: 'aborted', stopReason: 'aborted', closeReason: 'aborted', closedAt: old, completedAt: old })
  }
  const f = fixture('restart', {
    agents: {
      get: key => key === 'restart'
        ? { followup: m => f.messages.push(m) }
        : live.has(key) ? { id: key, status: 'running' } : null,
    },
  }, prepare)
  const recovered = jobs.loadSubordinateRaw('live-child')
  assert.equal(recovered.status, 'recovering')
  assert.notEqual(recovered.status, 'aborted')
  assert.equal(recovered.closedAt, 0)
  assert.ok(recovered.ownerInstance)
  // 不在线的遗留行保留待办但不再冒充 running。
  const dead = jobs.loadSubordinateRaw('dead-child')
  assert.equal(dead.status, 'unknown')
  assert.equal(dead.closedAt, 0)
  // 已关闭的误标 aborted 行在 agent 仍在线时重新打开跟踪。
  const reopened = jobs.loadSubordinateRaw('wrong-abort')
  assert.equal(reopened.status, 'recovering')
  assert.equal(reopened.closedAt, 0)
  assert.ok(reopened.reopenedAt > 0)
  // 真正的结束事件到达后补发回调，而不是永远丢失。
  live.delete('live-child')
  f.ctx.emit('agent/disposed', { agent: { id: 'live-child' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  const settled = jobs.loadSubordinateRaw('live-child')
  assert.equal(settled.status, 'recovered')
  assert.equal(settled.closeReason, 'recovered-after-restart')
  assert.ok(settled.closedAt > 0)
  const texts = f.messages.map(m => m.content[0].text)
  assert.ok(texts.some(t => t.includes('<supervisor-callback>') && t.includes('状态：recovered')))
  assert.equal(jobs.pendingFor('restart').some(x => x.subordinate === 'live-child'), false)
})

test('activation 以 AbortError 结算：保留 recovering 跟踪而非 aborted 终态', async () => {
  let rejectResult
  const f = fixture('interrupted', {
    subagents: {
      startActivation() {
        return { result: new Promise((_, reject) => { rejectResult = reject }) }
      },
    },
  })
  await f.call('enable')
  const { child_id } = await f.call('dispatch', { task: '重启中断' })
  rejectResult(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
  await new Promise(resolve => setTimeout(resolve, 10))
  const row = jobs.loadSubordinateRaw(child_id)
  assert.equal(row.status, 'recovering')
  assert.notEqual(row.status, 'aborted')
  assert.equal(row.closedAt, 0)
  assert.equal(row.interruptedReason, 'activation-aborted')
  assert.equal(jobs.pendingFor('interrupted').length, 1)
  assert.equal((await f.call('status')).tasks.length, 1)
})

test('watchdog 僵尸检查单：下属关闭/提醒超限自动 resolve 且不再重发', async () => {
  const f = fixture('zombie')
  await f.call('enable')
  const now = Date.now()
  jobs.registerSubordinate({ sessionId: 'gone', supervisor: 'zombie', dispatchedAt: now - 5000 })
  jobs.registerSubordinate({ sessionId: 'stuck', supervisor: 'zombie', dispatchedAt: now - 5000 })
  jobs.closeSubordinate('gone')
  const cfg = db.loadSessionConfig('zombie')
  cfg.checks = [
    { id: 'chk-gone', subordinate: 'gone', dispatchedAt: now - 5000, createdAt: now - 5000, attempts: 37, issuedAt: now - 5000, resolvedAt: 0, outcome: '' },
    { id: 'chk-stuck', subordinate: 'stuck', dispatchedAt: now - 5000, createdAt: now - 5000, attempts: 3, issuedAt: now - 5000, resolvedAt: 0, outcome: '' },
  ]
  db.saveSessionConfig(cfg)
  startWatchLoop(f.ctx)()
  const stored = db.loadSessionConfig('zombie')
  const gone = stored.checks.find(c => c.id === 'chk-gone')
  assert.equal(gone.outcome, 'abandoned')
  assert.ok(gone.resolvedAt > 0)
  assert.equal(gone.attempts, 37)
  const stuck = stored.checks.find(c => c.id === 'chk-stuck')
  assert.equal(stuck.outcome, 'stalled')
  assert.equal(stuck.attempts, 3)
  assert.equal(stored.checkLog.filter(l => l.action === 'auto-resolve').length, 2)
  // 一小时后重扫：不重发、不新增检查单，attempts 不再增长。
  assert.equal(scanOnce(now + 3600_000).actionable.some(p => p.supervisor === 'zombie'), false)
  startWatchLoop(f.ctx)()
  const again = db.loadSessionConfig('zombie')
  assert.equal(again.checks.filter(c => c.subordinate === 'stuck').length, 1)
  assert.equal(again.checks.find(c => c.id === 'chk-stuck').attempts, 3)
  assert.equal(again.checks.every(c => c.resolvedAt > 0), true)
})
