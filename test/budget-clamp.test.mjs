// 预算缺省上限 / 路由钳制 / 模型覆盖被忽略 的独立测试。
// 先固定 SUPERVISOR_HOME，只写临时目录，绝不读写真实 ~/.dsh/supervisor。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-budget-'))
process.env.SUPERVISOR_HOME = HOME

const { limitsFor, account, budgetPrompt, DEFAULT_LIMITS } = await import('../src/budget.mjs')
const { TOOL_SCHEMAS } = await import('../src/schema.mjs')
const db = await import('../src/store.mjs')
const { resolveRoute } = await import('../src/routes.mjs')
const { recentIssues } = await import('../src/debug.mjs')

after(() => rmSync(HOME, { recursive: true, force: true }))

const ID = 'sup-1'
const routing = {
  version: 1,
  mode: 'custom',
  routes: [
    { id: 'supervisor', enabled: true, description: '主管', provider: 'p', model: 'm-lead', reasoning_effort: '', max_tokens: 400000, max_steps: 24, max_minutes: 20 },
    { id: 'default', enabled: true, description: '默认档', provider: 'route-p', model: 'route-model', reasoning_effort: 'high', max_tokens: 100000, max_steps: 10, max_minutes: 5 },
    { id: 'loose', enabled: true, description: '未保存模型的档', provider: '', model: '', reasoning_effort: '', max_tokens: 50000, max_steps: 8, max_minutes: 4 },
  ],
}

await db.saveRegistryWith(reg => { reg.sessions[ID] = { sessionId: ID, supervisor: true, enabled: true }; return reg })
await db.saveSessionConfig({ sessionId: ID, enabled: true, routing })

const agent = { session: { id: ID } }
const ctxWith = () => { const logs = []; return { ctx: { logger: { warn: m => logs.push(String(m)) } }, logs } }

test('缺省上限：limitsFor 缺省返回保守默认，meter 任何情况都能判定超限', () => {
  assert.deepEqual(limitsFor({}), { tokens: 400000, steps: 24, minutes: 20 })
  assert.deepEqual(DEFAULT_LIMITS, { tokens: 400000, steps: 24, minutes: 20 })
  assert.deepEqual(limitsFor({ max_steps: 3 }), { tokens: 400000, steps: 3, minutes: 20 })
  assert.throws(() => limitsFor({ max_steps: 0 }), /预算 steps 必须是正整数/)
  // 完全不带上限字段的预算对象也必须判定超限（不允许“无上限”）
  assert.equal(account({ used: 400000, completed: 0, start: 0 }, null, 0), 'tokens')
  assert.equal(account({ used: 0, completed: 24, start: 0 }, null, 0), 'steps')
  assert.equal(account({ used: 0, completed: 0, start: 0 }, null, 20 * 60000), 'time')
  assert.equal(account({ used: 399999, completed: 23, start: 0 }, null, 20 * 60000 - 1), undefined)
  assert.match(budgetPrompt(limitsFor({})), /400000 个累计输入输出 Token、24 步、20 分钟/)
})

test('缺省上限：schema 为三项预算补 default', () => {
  const p = TOOL_SCHEMAS.supervisor_dispatch.properties
  assert.equal(p.max_tokens.default, 400000)
  assert.equal(p.max_steps.default, 24)
  assert.equal(p.max_minutes.default, 20)
})

test('路由钳制：单次上限不得超过路由档位，并写日志与回执通知', async () => {
  const { ctx, logs } = ctxWith()
  const out = await resolveRoute(ctx, agent, { task: 't', route: 'default', max_tokens: 9000000, max_steps: 99, max_minutes: 1 }, db.loadSessionConfig(ID))
  assert.equal(out.max_tokens, 100000)
  assert.equal(out.max_steps, 10)
  assert.equal(out.max_minutes, 1)
  assert.equal(out.provider, 'route-p')
  assert.equal(out.model, 'route-model')
  assert.ok(Array.isArray(out.route_notice))
  assert.equal(out.route_notice.filter(n => n.startsWith('预算被钳制')).length, 2)
  assert.ok(logs.some(l => l.includes('预算被钳制') && l.includes('max_tokens')))
  const codes = recentIssues(ID).map(i => i.code)
  assert.ok(codes.includes('BUDGET_CLAMPED'))
})

test('覆盖被忽略：路由已保存 provider/model/reasoning_effort 时忽略单次覆盖并明示', async () => {
  const { ctx, logs } = ctxWith()
  const out = await resolveRoute(ctx, agent, { task: 't', route: 'default', provider: 'evil-p', model: 'expensive-model', reasoning_effort: 'max' }, db.loadSessionConfig(ID))
  assert.equal(out.provider, 'route-p')
  assert.equal(out.model, 'route-model')
  assert.equal(out.reasoning_effort, 'high')
  assert.equal(out.route_notice.length, 3)
  assert.ok(out.route_notice.every(n => n.startsWith('覆盖被忽略') && n.includes('实际使用路由模型')))
  assert.ok(logs.some(l => l.includes('覆盖被忽略')))
  assert.ok(recentIssues(ID).some(i => i.code === 'MODEL_OVERRIDE_IGNORED'))
})

test('覆盖被忽略：路由未保存对应项时仍允许显式指定，且无通知', async () => {
  const { ctx } = ctxWith()
  const out = await resolveRoute(ctx, agent, { task: 't', route: 'loose', provider: 'explicit-p', model: 'explicit-model', reasoning_effort: 'low' }, db.loadSessionConfig(ID))
  assert.equal(out.provider, 'explicit-p')
  assert.equal(out.model, 'explicit-model')
  assert.equal(out.reasoning_effort, 'low')
  assert.equal(out.route_notice, undefined)
})
