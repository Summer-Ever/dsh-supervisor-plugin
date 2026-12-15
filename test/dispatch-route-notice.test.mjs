// 派工回执透传 route_notice 的独立测试：supervisor_dispatch / supervisor_dispatch_batch。
// 只写临时 SUPERVISOR_HOME，绝不读写真实 ~/.dsh/supervisor。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-route-notice-'))
process.env.SUPERVISOR_HOME = HOME
after(() => rmSync(HOME, { recursive: true, force: true }))

const { apply } = await import('../index.js')
const db = await import('../src/store.mjs')
const { resolveRoute } = await import('../src/routes.mjs')

const ID = 'sup-route-notice'
const routing = {
  version: 1,
  mode: 'custom',
  routes: [
    { id: 'supervisor', enabled: true, description: '主管', provider: 'p', model: 'm-lead', reasoning_effort: '', max_tokens: 400000, max_steps: 24, max_minutes: 20 },
    { id: 'default', enabled: true, description: '默认档', provider: 'route-p', model: 'route-model', reasoning_effort: 'high', max_tokens: 100000, max_steps: 10, max_minutes: 5 },
    { id: 'loose', enabled: true, description: '未保存模型的档', provider: '', model: '', reasoning_effort: '', max_tokens: 50000, max_steps: 8, max_minutes: 4 },
  ],
}

function fixture() {
  const handlers = new Map()
  const tools = {}
  const ctx = {
    inject(_, use) { use(ctx) },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    logger: { warn() {}, info() {} },
    tools: { register(tool) { tools[tool.name] = tool } },
    systemPrompt: { section() {} },
    agents: { get: () => null },
    subagents: { startActivation() { return { result: new Promise(() => {}), dispose() {} } } },
  }
  apply(ctx, { watch: false })
  const context = id => ({ agent: { session: { id, meta: {} }, ctx: { tools: { guard: () => () => {} } } } })
  return { ctx, call(key, args = {}, id = ID) { return tools[`supervisor_${key}`].execute(args, context(id)) } }
}

await db.saveRegistryWith(reg => { reg.sessions[ID] = { sessionId: ID, supervisor: true, enabled: true }; return reg })
await db.saveSessionConfig({ sessionId: ID, enabled: true, routing })
const f = fixture()

const agent = { session: { id: ID } }
const expectedNotices = async args => {
  const out = await resolveRoute({ logger: { warn() {} } }, agent, { ...args }, db.loadSessionConfig(ID))
  return out.route_notice ?? []
}

test('① 传入模型/供应商覆盖且路由已保存配置：supervisor_dispatch 回执带 route_notice，与 resolveRoute 一致', async () => {
  const args = { task: '覆盖被忽略的任务', route: 'default', provider: 'evil-p', model: 'expensive-model', reasoning_effort: 'max' }
  const result = await f.call('dispatch', args)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'dispatched')
  assert.equal(typeof result.child_id, 'string')
  assert.ok(Array.isArray(result.route_notice), '回执必须带 route_notice 数组')
  assert.equal(result.route_notice.length, 3)
  assert.deepEqual(result.route_notice, await expectedNotices(args))
  assert.ok(result.route_notice.every(n => typeof n === 'string' && n.startsWith('覆盖被忽略')))
  // 既有返回字段不变。
  assert.deepEqual(Object.keys(result).sort(), ['child_id', 'name', 'ok', 'route_notice', 'status', 'supervisor'].sort())
})

test('② 没有覆盖被忽略时不产生误导性通知：回执 route_notice 为空数组', async () => {
  const noOverride = await f.call('dispatch', { task: '不传覆盖的任务', route: 'default' })
  assert.deepEqual(noOverride.route_notice, [])
  // 路由未保存对应项时显式指定不算覆盖被忽略，同样不得产生通知。
  const explicit = await f.call('dispatch', { task: '路由未保存模型的任务', route: 'loose', provider: 'explicit-p', model: 'explicit-model' })
  assert.deepEqual(explicit.route_notice, [])
  assert.equal(explicit.status, 'dispatched')
})

test('③ 失败路径不变：未配置路由 / 未授权 / 批量失败项都不带 route_notice，也不吞错', async () => {
  await assert.rejects(() => f.call('dispatch', { task: 'x', route: 'nope' }), /路由 nope 未配置或已禁用/)
  await assert.rejects(() => f.call('dispatch', { task: 'x' }, 'plain-session'), /未启用主管模式/)
  const batch = await f.call('dispatch_batch', { tasks: [
    { task: '批量成功项', route: 'default', model: 'expensive-model' },
    { task: '批量失败项', route: 'nope' },
  ] })
  assert.equal(batch.dispatched.length, 1)
  assert.equal(batch.failed.length, 1)
  assert.equal(batch.dispatched[0].index, 0)
  assert.ok(Array.isArray(batch.dispatched[0].route_notice) && batch.dispatched[0].route_notice.length === 1)
  assert.equal('route_notice' in batch.failed[0], false, '失败项不得新增 route_notice 字段')
  assert.match(batch.failed[0].error, /路由 nope 未配置或已禁用/)
  assert.deepEqual(Object.keys(batch.failed[0]).sort(), ['debug', 'error', 'index'])
})

test('④ 两种入口行为一致：批量每项各自带自己的通知', async () => {
  const batch = await f.call('dispatch_batch', { tasks: [
    { task: '批量项甲', route: 'default', provider: 'evil-p' },
    { task: '批量项乙', route: 'loose', model: 'explicit-model' },
  ] })
  assert.equal(batch.dispatched.length, 2)
  assert.equal(batch.failed.length, 0)
  assert.deepEqual(batch.dispatched[0].route_notice, await expectedNotices({ task: '批量项甲', route: 'default', provider: 'evil-p' }))
  assert.deepEqual(batch.dispatched[1].route_notice, [])
  // 单次入口对同一参数给出相同通知。
  const single = await f.call('dispatch', { task: '批量项甲', route: 'default', provider: 'evil-p', independent: true })
  assert.deepEqual(single.route_notice, batch.dispatched[0].route_notice)
})
