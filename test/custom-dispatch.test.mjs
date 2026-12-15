// 自定义指派 supervisor_dispatch_custom 的独立测试。
// 覆盖：显式模型透传且不被忽略；普通派工行为不变；预算钳制；非主管被拒；未配置路由可用；记录留痕；参数面；提示词说明。
// 只写临时 SUPERVISOR_HOME，绝不读写真实 ~/.dsh/supervisor。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-custom-dispatch-'))
process.env.SUPERVISOR_HOME = HOME
after(() => rmSync(HOME, { recursive: true, force: true }))

const { apply } = await import('../index.js')
const db = await import('../src/store.mjs')
const jobs = await import('../src/subordinates.mjs')
const { TOOL_SCHEMAS } = await import('../src/schema.mjs')

const ID = 'sup-custom-dispatch'
const NOROUTE = 'sup-custom-noroute'
const PLAIN = 'plain-custom-session'
const PROMPT = 'sup-custom-prompt'

const routing = {
  version: 1,
  mode: 'custom',
  routes: [
    { id: 'supervisor', enabled: true, description: '主管', provider: 'p', model: 'm-lead', reasoning_effort: '', max_tokens: 400000, max_steps: 24, max_minutes: 20 },
    { id: 'default', enabled: true, description: '默认档', provider: 'route-p', model: 'route-model', reasoning_effort: 'high', max_tokens: 100000, max_steps: 10, max_minutes: 5 },
  ],
}

function fixture() {
  const handlers = new Map()
  const tools = {}
  const activations = []
  let section
  const ctx = {
    inject(_, use) { use(ctx) },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    logger: { warn() {}, info() {} },
    tools: { register(tool) { tools[tool.name] = tool } },
    systemPrompt: { section(s) { section = s } },
    agents: { get: () => null },
    subagents: { startActivation(spec) { activations.push(spec); return { result: new Promise(() => {}), dispose() {} } } },
  }
  apply(ctx, { watch: false })
  const context = id => ({ agent: { session: { id, meta: {} }, ctx: { tools: { guard: () => () => {} } } } })
  return {
    ctx, tools, activations,
    call(key, args = {}, id = ID) { return tools[`supervisor_${key}`].execute(args, context(id)) },
    prompt(id = ID) { return section.text(context(id)) },
  }
}

await db.saveRegistryWith(reg => {
  reg.sessions[ID] = { sessionId: ID, supervisor: true, enabled: true }
  reg.sessions[NOROUTE] = { sessionId: NOROUTE, supervisor: true, enabled: true }
  return reg
})
await db.saveSessionConfig({ sessionId: ID, enabled: true, routing })
await db.saveSessionConfig({ sessionId: NOROUTE, enabled: true })
const f = fixture()

test('① 显式 provider/model/reasoning_effort 透传到宿主激活，且不被 pick() 忽略', async () => {
  const result = await f.call('dispatch_custom', { task: '自定义指派任务甲', provider: 'explicit-p', model: 'explicit-model', reasoning_effort: 'max' })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'dispatched')
  assert.equal(result.custom_dispatch, true)
  assert.deepEqual(result.custom_model, { provider: 'explicit-p', model: 'explicit-model', reasoning_effort: 'max' })
  assert.ok(result.route_notice.some(n => n.includes('自定义指派') && n.includes('explicit-p') && n.includes('explicit-model') && n.includes('max')), '回执 notice 必须写明自定义指派与实际模型')
  assert.equal(result.route_notice.some(n => n.includes('覆盖被忽略')), false, '自定义指派不得触发覆盖被忽略')
  const spec = f.activations.at(-1)
  assert.ok(spec, '必须调用宿主 startActivation')
  const dump = JSON.stringify(spec)
  assert.ok(dump.includes('explicit-p') && dump.includes('explicit-model'), '显式 provider/model 必须到达宿主激活参数')
  assert.equal(dump.includes('route-model'), false, '不得回落到路由绑定模型')
})

test('② 普通 supervisor_dispatch / supervisor_dispatch_batch 行为不变：路由已保存时模型覆盖仍被忽略', async () => {
  const result = await f.call('dispatch', { task: '普通派工任务乙', route: 'default', provider: 'evil-p', model: 'expensive-model' })
  assert.equal(result.status, 'dispatched')
  assert.deepEqual(Object.keys(result).sort(), ['child_id', 'name', 'ok', 'route_notice', 'status', 'supervisor'].sort(), '普通派工返回字段集合不变')
  assert.equal(result.custom_dispatch, undefined)
  assert.equal(result.route_notice.length, 2)
  assert.ok(result.route_notice.every(n => n.startsWith('覆盖被忽略')), '必须记覆盖被忽略 notice')
  const row = jobs.loadSubordinateRaw(result.child_id)
  assert.equal(row.model, 'route-model', '普通派工必须使用路由模型')
  assert.equal(row.provider, 'route-p')
  assert.equal(row.customDispatch, undefined)
  const spec = JSON.stringify(f.activations.at(-1))
  assert.ok(spec.includes('route-model') && !spec.includes('expensive-model'))
  // MODEL_OVERRIDE_IGNORED 记录（形状无关的断言）。
  const debug = await import('../src/debug.mjs')
  const issues = typeof debug.recentIssues === 'function' ? debug.recentIssues(ID) : debug.recentIssues
  assert.ok(JSON.stringify(issues ?? []).includes('MODEL_OVERRIDE_IGNORED'), '必须记录 MODEL_OVERRIDE_IGNORED')
  const batch = await f.call('dispatch_batch', { tasks: [{ task: '批量普通任务', route: 'default', model: 'expensive-model' }] })
  assert.equal(batch.dispatched.length, 1)
  assert.equal(batch.failed.length, 0)
  assert.ok(batch.dispatched[0].route_notice.some(n => n.startsWith('覆盖被忽略')))
  assert.equal(batch.dispatched[0].custom_dispatch, undefined)
})

test('③ 预算钳制对自定义指派仍生效（上限取启用的 default 路由 100000/10/5）', async () => {
  const result = await f.call('dispatch_custom', { task: '预算钳制任务丙', provider: 'explicit-p', model: 'explicit-model', max_tokens: 999999, max_steps: 99, max_minutes: 60 })
  assert.equal(result.status, 'dispatched')
  assert.ok(result.route_notice.some(n => n.includes('预算被钳制：max_tokens 请求 999999')), 'max_tokens 必须被钳制')
  assert.ok(result.route_notice.some(n => n.includes('预算被钳制：max_steps 请求 99')), 'max_steps 必须被钳制')
  assert.ok(result.route_notice.some(n => n.includes('预算被钳制：max_minutes 请求 60')), 'max_minutes 必须被钳制')
  const limits = JSON.stringify(jobs.loadSubordinateRaw(result.child_id).limits ?? {})
  assert.ok(limits.includes('100000') && limits.includes('10') && limits.includes('5'), `实际预算必须等于上限：${limits}`)
  await assert.rejects(() => f.call('dispatch_custom', { task: '非法预算任务', provider: 'explicit-p', model: 'explicit-model', max_tokens: 0 }), /预算 max_tokens 必须是正整数/)
})

test('④ 未配置路由时自定义指派仍可用（回落保守默认上限）', async () => {
  const result = await f.call('dispatch_custom', { task: '无路由任务丁', provider: 'explicit-p2', model: 'explicit-model2', max_tokens: 999999 }, NOROUTE)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'dispatched')
  assert.equal(result.custom_dispatch, true)
  assert.ok(result.route_notice.some(n => n.includes('自定义指派') && n.includes('explicit-model2')))
  assert.ok(result.route_notice.some(n => n.includes('预算被钳制：max_tokens 请求 999999')), '无路由时也必须钳制到保守默认 400000')
  // 普通派工在未配置路由的会话上传 route 仍然报错，行为不变。
  await assert.rejects(() => f.call('dispatch', { task: '无路由普通派工', route: 'default' }, NOROUTE), /未配置路由/)
})

test('⑤ 非主管会话调用 supervisor_dispatch_custom 被拒绝', async () => {
  await assert.rejects(() => f.call('dispatch_custom', { task: '越权任务', provider: 'p', model: 'm' }, PLAIN), /未启用主管模式/)
  await assert.rejects(() => f.call('dispatch', { task: '越权任务' }, PLAIN), /未启用主管模式/)
  assert.equal(db.loadRegistry().sessions[PLAIN]?.supervisor, undefined, '被拒绝的会话不得被写成主管')
})

test('⑥ 自定义指派必须显式给出 provider 与 model，且不接受 route', async () => {
  await assert.rejects(() => f.call('dispatch_custom', { task: '缺模型任务', provider: 'explicit-p' }), /自定义指派必须显式给出 model/)
  await assert.rejects(() => f.call('dispatch_custom', { task: '缺供应商任务', model: 'explicit-model' }), /自定义指派必须显式给出 provider/)
  await assert.rejects(() => f.call('dispatch_custom', { task: '带路由任务', provider: 'explicit-p', model: 'explicit-model', route: 'default' }), /自定义指派不接受 route/)
})

test('⑦ 下属记录留痕：customDispatch / customModel', async () => {
  const result = await f.call('dispatch_custom', { task: '留痕任务戊', provider: 'explicit-p3', model: 'explicit-model3', reasoning_effort: 'high' })
  const row = jobs.loadSubordinateRaw(result.child_id)
  assert.equal(row.customDispatch, true)
  assert.deepEqual(row.customModel, { provider: 'explicit-p3', model: 'explicit-model3', reasoning_effort: 'high' })
  assert.ok(JSON.stringify(row).includes('explicit-model3'))
})

test('⑧ 工具参数面：supervisor_dispatch_custom = 普通派工参数去掉 route', async () => {
  const custom = TOOL_SCHEMAS.supervisor_dispatch_custom
  const normal = TOOL_SCHEMAS.supervisor_dispatch
  assert.equal(custom.additionalProperties, false)
  assert.deepEqual(custom.required, ['task'])
  assert.equal('route' in custom.properties, false)
  assert.deepEqual(Object.keys(custom.properties).sort(), Object.keys(normal.properties).filter(k => k !== 'route').sort())
})

test('⑨ 主管提示词包含自定义指派使用说明', async () => {
  await f.call('enable', { enabled: true }, PROMPT)
  const text = f.prompt(PROMPT)
  assert.ok(text.includes('supervisor_dispatch_custom'), '提示词必须提到新工具')
  assert.ok(text.includes('不会自动回退'), '提示词必须说明插件不自动回退')
  assert.ok(text.includes('仍严格走路由'), '提示词必须说明普通派工仍走路由')
})

test('⑩ 主管模式停用时自定义指派与普通派工同样被拒，重新启用后恢复', async () => {
  const DISABLED = 'sup-custom-disabled'
  // 登记表里是主管但 enabled=false（主管模式已停用）；会话配置保持启用，隔离出「停用」这一单一变量。
  await db.saveRegistryWith(reg => {
    reg.sessions[DISABLED] = { sessionId: DISABLED, supervisor: true, enabled: false }
    return reg
  })
  await db.saveSessionConfig({ sessionId: DISABLED, enabled: true, routing })
  const before = f.activations.length
  assert.equal(f.prompt(DISABLED), '', '停用后不得注入主管协议，也不得给出自定义指派说明')
  const customError = await f.call('dispatch_custom', { task: '停用态自定义任务', provider: 'p', model: 'm' }, DISABLED).then(() => null, e => e)
  const plainError = await f.call('dispatch', { task: '停用态普通任务' }, DISABLED).then(() => null, e => e)
  assert.ok(customError instanceof Error, '停用态自定义指派必须抛错而不是静默成功')
  assert.ok(plainError instanceof Error, '停用态普通派工必须抛错')
  assert.match(customError.message, /主管模式已停用/, '自定义指派必须走同一条调用期鉴权')
  assert.match(plainError.message, /主管模式已停用/, '普通派工必须走同一条调用期鉴权')
  assert.equal(f.activations.length, before, '停用态不得启动任何子代理激活')
  assert.equal(jobs.listSubordinates().filter(r => r.supervisor === DISABLED).length, 0, '停用态不得登记下属')
  // 配置变更：重新启用后自定义指派恢复可用，且仍按显式模型派发。
  await f.call('enable', { enabled: true }, DISABLED)
  const restored = await f.call('dispatch_custom', { task: '恢复后自定义任务', provider: 'explicit-p9', model: 'explicit-model9' }, DISABLED)
  assert.equal(restored.status, 'dispatched')
  assert.equal(restored.custom_dispatch, true)
  assert.ok(JSON.stringify(f.activations.at(-1)).includes('explicit-model9'), '恢复后必须按显式模型派发')
  assert.ok(f.prompt(DISABLED).includes('supervisor_dispatch_custom'), '重新启用后提示词恢复自定义指派说明')
})
