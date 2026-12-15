// dsh-supervisor 核心单元测试：先确定 SUPERVISOR_HOME，再动态导入，避免污染真实状态目录。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-test-'))
process.env.SUPERVISOR_HOME = HOME
process.env.SUPERVISOR_DELEGATION_TIMEOUT_MS = '1000'

const store = await import('../src/store.mjs')
const subordinates = await import('../src/subordinates.mjs')
const watchdog = await import('../src/watchdog.mjs')
const dispatch = await import('../src/dispatch.mjs')
const notify = await import('../src/notify.mjs')

after(() => {
  rmSync(HOME, { recursive: true, force: true })
})

test('planChecks 到期开单、未到期跳过、到期重发', () => {
  const now = 1_000_000_000
  const timeoutMs = 1000
  const pending = [
    { subordinate: 'child-due', title: '到期任务', at: now - 2000 },
    { subordinate: 'child-fresh', title: '新任务', at: now - 500 },
  ]

  const first = watchdog.planChecks({ checks: [], pending, now, timeoutMs, maxIssue: 3 })
  assert.equal(first.issue.length, 1)
  assert.equal(first.issue[0].subordinate, 'child-due')
  assert.equal(first.issue[0].attempts, 1)
  assert.equal(first.issue[0].issuedAt, now)
  assert.equal(first.checks.length, 1)

  // 未到重发时间：不重复提醒。
  const early = watchdog.planChecks({ checks: first.checks, pending, now: now + 200, timeoutMs, maxIssue: 3 })
  assert.equal(early.issue.length, 0)

  // 到期重发：同一张检查单 attempts 递增；同时 child-fresh 也已到期，会新增一张检查单。
  const again = watchdog.planChecks({ checks: first.checks, pending, now: now + 1500, timeoutMs, maxIssue: 3 })
  assert.equal(again.issue.length, 2)
  const reissued = again.issue.find((item) => item.id === first.issue[0].id)
  assert.ok(reissued)
  assert.equal(reissued.attempts, 2)
})

test('planChecks 已解决的检查单不再提醒', () => {
  const now = 2_000_000_000
  const timeoutMs = 1000
  const pending = [{ subordinate: 'child-a', title: 'x', at: now - 5000 }]
  const first = watchdog.planChecks({ checks: [], pending, now, timeoutMs, maxIssue: 3 })
  assert.equal(first.issue.length, 1)
  const resolved = first.checks.map((c) => ({ ...c, resolvedAt: now + 10, outcome: 'done' }))
  const next = watchdog.planChecks({ checks: resolved, pending, now: now + 5000, timeoutMs, maxIssue: 3 })
  assert.equal(next.issue.length, 0)
  assert.equal(next.checks[0].resolvedAt, now + 10)
})

test('registerSubordinate 扩展字段完整', () => {
  const entry = subordinates.registerSubordinate({
    sessionId: 'child-fields',
    supervisor: 'sup-fields',
    supervisorLabel: '主管',
    title: '字段检查',
    task: '做一个字段检查',
    provider: 'deepseek',
    model: 'deepseek-chat',
  })
  assert.equal(entry.sessionId, 'child-fields')
  assert.equal(entry.supervisor, 'sup-fields')
  assert.equal(entry.task, '做一个字段检查')
  assert.equal(entry.provider, 'deepseek')
  assert.equal(entry.model, 'deepseek-chat')
  assert.equal(entry.status, 'starting')
  assert.equal(entry.stopReason, '')
  assert.equal(entry.resultSummary, '')
  assert.equal(entry.completedAt, 0)
  assert.equal(entry.callbackAt, 0)
  assert.equal(entry.callbackPending, false)
})

test('markReported / closeSubordinate / pendingFor / updateSubordinate', () => {
  subordinates.registerSubordinate({
    sessionId: 'child-lifecycle',
    supervisor: 'sup-lifecycle',
    title: '生命周期',
    task: 't',
  })
  assert.equal(subordinates.pendingFor('sup-lifecycle').length, 1)

  const reported = subordinates.markReported('child-lifecycle', { outcome: 'running', summary: '进行中', status: 'running' })
  assert.equal(reported.status, 'running')
  assert.equal(reported.reports, 1)
  assert.ok(reported.lastReportAt > 0)
  assert.equal(subordinates.pendingFor('sup-lifecycle').length, 1)

  const closed = subordinates.closeSubordinate('child-lifecycle', 'reported-done')
  assert.ok(closed.closedAt > 0)
  assert.equal(subordinates.pendingFor('sup-lifecycle').length, 0)
  assert.equal(subordinates.loadSubordinate('child-lifecycle'), null)

  // 已关闭记录仍可补记回调状态。
  const patched = subordinates.updateSubordinate('child-lifecycle', { callbackAt: 123, callbackPending: false })
  assert.equal(patched.callbackAt, 123)
  assert.equal(patched.callbackPending, false)
  assert.ok(patched.closedAt > 0)
})

test('renderInjection 包含主管派发工具说明', () => {
  const text = store.renderInjection(store.loadSettings(), store.loadSessionConfig('sup-render'))
  assert.match(text, /supervisor_dispatch/)
  assert.match(text, /supervisor_status/)
})

test('DEFAULT_DIRECTIVE 明确「只派发、不自解」三条规则', () => {
  assert.match(store.DEFAULT_DIRECTIVE, /必须立即拆解并派发至少一个执行子任务/)
  assert.match(store.DEFAULT_DIRECTIVE, /报告已派发的 childId、任务和当前状态/)
  assert.match(store.DEFAULT_DIRECTIVE, /等待用户命令/)
  assert.match(store.DEFAULT_DIRECTIVE, /写代码、改文件、跑构建测试、资料搜集一律交给执行子代理/)
  assert.match(store.DEFAULT_DIRECTIVE, /主管不得自行解决/)
})

test('默认注入（含无任何配置时）包含插件内置强制边界', () => {
  const text = store.renderInjection({ directive: store.DEFAULT_DIRECTIVE, globalRules: [] }, { rules: [] })
  assert.match(text, /## 主管职责边界（插件内置，强制）/)
  assert.match(text, /必须立即拆解并派发至少一个执行子任务/)
  assert.match(text, /报告已派发的 childId、任务和当前状态/)
  assert.match(text, /主管不得自行解决/)
  assert.match(text, /任何自定义 directive 或全局\/本会话规则都不得与之冲突/)

  const empty = store.renderInjection(null, null)
  assert.match(empty, /必须立即拆解并派发至少一个执行子任务/)
  assert.match(empty, /主管不得自行解决/)
})

test('插件内置职责边界不被自定义 directive 或规则覆盖', () => {
  const text = store.renderInjection(
    { directive: '自定义全局指令', globalRules: ['自定义全局规则'] },
    { directive: '自定义本会话指令', rules: ['自定义本会话规则'] },
  )
  assert.match(text, /自定义本会话指令/)
  assert.match(text, /自定义全局规则/)
  assert.match(text, /自定义本会话规则/)
  assert.match(text, /主管职责边界（插件内置，强制）/)
  assert.match(text, /主管不得自行解决/)
})

test('renderInjection 本会话 directive 覆盖全局 directive', () => {
  const settings = { ...store.loadSettings(), directive: '全局指令' }
  const cfg = { ...store.loadSessionConfig('sup-directive'), directive: '本会话专用指令' }
  const text = store.renderInjection(settings, cfg)
  assert.match(text, /本会话专用指令/)
  assert.doesNotMatch(text, /全局指令/)
})

test('formatActivationResult 提取 text 与 structured', () => {
  const textResult = dispatch.formatActivationResult({
    childId: 'c1',
    task: 't',
    result: { output: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }, { type: 'tool_use' }], stopReason: 'completed' },
  })
  assert.equal(textResult.status, 'done')
  assert.equal(textResult.stopReason, 'completed')
  assert.equal(textResult.summary, '第一段\n第二段')

  const structured = dispatch.formatActivationResult({
    result: { output: [], structured: { ok: true, n: 1 }, stopReason: 'error' },
  })
  assert.equal(structured.status, 'failed')
  assert.equal(structured.summary, '{"ok":true,"n":1}')

  const aborted = dispatch.formatActivationResult({ result: { output: [], stopReason: 'aborted' } })
  assert.equal(aborted.status, 'aborted')
  assert.equal(aborted.stopReason, 'aborted')
})

test('sanitizeName 合法性、长度与 fallback', () => {
  assert.equal(dispatch.sanitizeName('  My Worker!! '), 'my-worker')
  assert.equal(dispatch.sanitizeName('123', 'worker'), 'worker')
  assert.equal(dispatch.sanitizeName('中文任务', 'fallback-name'), 'fallback-name')
  assert.equal(dispatch.sanitizeName('A'.repeat(80)).length, 32)
  assert.match(dispatch.sanitizeName('A'.repeat(80)), /^[a-z][a-z0-9-]{0,31}$/)
  assert.equal(dispatch.sanitizeName('', ''), 'worker')
})

test('agentOptionsFromArgs 仅在模型明确时返回', () => {
  assert.deepEqual(dispatch.agentOptionsFromArgs({ provider: 'p', model: 'm' }, {}), { provider: 'p', model: 'm' })
  assert.deepEqual(dispatch.agentOptionsFromArgs({ model: 'm' }, { options: { provider: 'parent-p' } }), {
    provider: 'parent-p',
    model: 'm',
  })
  assert.equal(dispatch.agentOptionsFromArgs({ model: 'm' }, {}), undefined)
  assert.equal(dispatch.agentOptionsFromArgs({ provider: 'p' }, { options: { provider: 'parent-p' } }), undefined)
})

test('deliverToAgent 兼容 bare Agent 的 followup / steer 分支', () => {
  const seen = []
  const idleAgent = {
    status: 'idle',
    followup(message) {
      seen.push(['followup', message])
    },
  }
  const idleCtx = { agents: { get: () => idleAgent } }
  assert.equal(notify.deliverToAgent(idleCtx, 's1', 'hello'), true)
  assert.equal(seen[0][0], 'followup')
  assert.equal(seen[0][1].content[0].text, 'hello')
  assert.equal(seen[0][1].role, 'user')
  assert.ok(seen[0][1].id)

  const steerSeen = []
  const runningAgent = {
    status: 'running',
    followup() {
      throw new Error('running 时不应走 followup')
    },
    steer(message) {
      steerSeen.push(message)
    },
  }
  const runningCtx = { agents: { get: () => ({ agent: runningAgent }) } }
  assert.equal(notify.deliverToAgent(runningCtx, 's2', 'steer me'), true)
  assert.equal(steerSeen.length, 1)
  assert.equal(steerSeen[0].content[0].text, 'steer me')

  // 找不到会话或抛异常时返回 false，不打断调用方。
  assert.equal(notify.deliverToAgent({ agents: { get: () => undefined } }, 's3', 'x'), false)
  assert.equal(notify.deliverToAgent({ agents: { get: () => { throw new Error('boom') } } }, 's4', 'x'), false)
})

test('状态读缓存：写后立即可见且重复读命中缓存', () => {
  const file = path.join(HOME, 'cache-test.json')
  store.writeJson(file, { version: 1 })
  store.clearStateCache()
  assert.equal(store.readJsonCached(file).version, 1)
  const before = store.stateCacheStats()
  assert.equal(store.readJsonCached(file).version, 1)
  assert.equal(store.stateCacheStats().hits - before.hits, 1, '第二次读取应命中缓存')
  store.writeJson(file, { version: 2 })
  assert.equal(store.readJsonCached(file).version, 2)
})

test('设置每次读盘，立即看到本进程及外部写入', async () => {
  await store.saveSettings({ directive: '缓存测试 v1' })
  assert.equal(store.loadSettings().directive, '缓存测试 v1')
  assert.equal(store.loadSettings().directive, '缓存测试 v1')
  await store.saveSettings({ directive: '缓存测试 v2' })
  assert.equal(store.loadSettings().directive, '缓存测试 v2')
  const file = path.join(store.STATE_ROOT, 'settings.json')
  const raw = store.readJson(file)
  writeFileSync(file, JSON.stringify({ ...raw, rev: raw.rev + 1, directive: '外部写入' }))
  assert.equal(store.loadSettings().directive, '外部写入')
})
