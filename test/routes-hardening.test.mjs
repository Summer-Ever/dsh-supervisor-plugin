// 回归：模型选择不再有白名单/授权/目录/角色限制，所有宿主公布模型都可选可保存。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-routes-unlocked-'))
process.env.SUPERVISOR_HOME = HOME
const { installMode, checkModels, effortWarnings } = await import('../src/routes.mjs')
const { unwrapCommandReply } = await import('../src/reply.mjs')
const db = await import('../src/store.mjs')
test.after?.(() => rmSync(HOME, { recursive: true, force: true }))

function setup(opts = {}) {
  let command
  const models = [{ id: 'm4' }, { id: 'flash', reasoning: { efforts: [{ id: 'low' }] } }, { id: 'any-model' }]
  const agent = { session: { id: 'unlock-' + Math.random().toString(36).slice(2, 8) }, options: { provider: 'p', model: 'm4' }, status: 'idle',
    model: { current: () => agent.options, select: s => { agent.options = s } } }
  const ctx = {
    // 档位来源已改为宿主解析接口 resolveModelInfo（返回的档位元素带 id），listModels 不再带 reasoning。
    llm: opts.llm === undefined ? { listProviders: () => [{ id: 'p' }, { id: 'q' }], listModels: async (id) => id === 'p' ? models : [{ id: 'other' }],
      resolveCallConfig: async () => {},
      resolveModelInfo: async (_provider, model) => model === 'flash' ? { id: 'flash', reasoning: { efforts: [{ id: 'low', name: '低' }] } } : { id: model } } : opts.llm,
    // 宿主仍可能报告一个很窄的 allowedRoutes；插件必须完全忽略它。
    subagentModelSelection: { allowedRoutes: () => [{ provider: 'p', model: 'm4' }] },
    sessionController: { agents: { serializeImageAdmission: (_, fn) => fn() } },
    inject: (_, fn) => fn({ commands: { register: spec => { command = spec } } }),
  }
  installMode(ctx, async (a, opts = {}) => {
    await db.saveSettings({ enabled: true })
    await db.registerSession({ sessionId: a.session.id, cwd: '', title: 'unlock' })
    await db.setSessionFlags(a.session.id, { supervisor: true, enabled: opts.enabled !== false })
    await db.saveSessionConfig({ ...db.loadSessionConfig(a.session.id), enabled: opts.enabled !== false })
    await db.saveRegistryWith(() => undefined)
  })
  const call = async (action, config) => {
    const r = await command.handler({ agent, rawInput: JSON.stringify({ action, config }) })
    if (r.kind === 'error') throw Error(r.text)
    return unwrapCommandReply(r)
  }
  return { agent, call }
}
const route = (id, provider, model, effort = '') => ({ id, description: id, enabled: true, provider, model, reasoning_effort: effort, max_tokens: 1000, max_steps: 8, max_minutes: 5 })
const config = (routes) => ({ version: 1, mode: 'custom', routes })

test('catalog 返回宿主全部模型并全部标为可选，忽略 allowedRoutes', async () => {
  const { call } = setup()
  const got = await call('get')
  assert.equal(got.childSelection, true)
  assert.equal(got.hint, '')
  assert.deepEqual(got.models.map(m => `${m.provider}/${m.model}`), ['p/m4', 'p/flash', 'p/any-model', 'q/other'])
  assert.equal(got.models.every(m => m.child === true), true)
  assert.equal(got.models.some(m => m.model === 'any-model'), true)
})

test('save 自动把不可用模型替换为父会话当前模型，可用模型保持原样', async () => {
  const { call } = setup()
  const cfg = config([route('supervisor', 'x', 'not-in-catalog', 'ultra'), route('default', 'p', 'flash', 'high'), route('development', 'q', 'other')])
  const got = await call('save', cfg)
  const byId = Object.fromEntries(got.config.routes.map(r => [r.id, r]))
  assert.equal(byId.supervisor.provider, 'p')
  assert.equal(byId.supervisor.model, 'm4')
  assert.equal(byId.supervisor.reasoning_effort, '')
  assert.equal(byId.default.provider, 'p')
  assert.equal(byId.default.model, 'flash')
  assert.equal(byId.default.reasoning_effort, '')
  assert.equal(byId.development.provider, 'q')
  assert.equal(byId.development.model, 'other')
  assert.ok(got.modelWarnings.some(w => w.includes('not-in-catalog')))
})

test('enable 不再因未授权/目录外/Flash 角色限制而拒绝，并把目录外模型替换为父模型', async () => {
  const { call } = setup()
  const cfg = config([route('supervisor', 'x', 'not-in-catalog'), route('default', 'p', 'flash', 'low'), route('development', 'p', 'flash', 'low'), route('research', 'q', 'other')])
  const got = await call('enable', cfg)
  assert.equal(got.saved, true)
  assert.equal(got.activeConfig.routes.find(r => r.id === 'development').model, 'flash')
  assert.equal(got.activeConfig.routes.find(r => r.id === 'development').reasoning_effort, 'low')
  assert.equal(got.activeConfig.routes.find(r => r.id === 'supervisor').provider, 'p')
  assert.equal(got.activeConfig.routes.find(r => r.id === 'supervisor').model, 'm4')
})

test('catalog 读取失败时回退父会话当前模型，面板不会误报无可用模型', async () => {
  const { call } = setup({ llm: null })
  const got = await call('get')
  assert.deepEqual(got.models.map(m => `${m.provider}/${m.model}`), ['p/m4'])
  assert.equal(got.listErrors.length, 1)
})

test('save 不会顺带关闭已开启的主管模式', async () => {
  const { call } = setup()
  const cfg = config([route('supervisor', 'p', 'm4'), route('default', 'p', 'flash', 'low')])
  const enabled = await call('enable', cfg)
  assert.equal(enabled.enabled, true)
  const got = await call('save', cfg)
  assert.equal(got.enabled, true)
  assert.equal(got.registered, true)
})

test('旧校验辅助函数不再拒绝或改写任何模型', () => {
  assert.deepEqual(checkModels([route('default', 'x', 'not-in-catalog')], [], [{ provider: 'x', message: 'offline' }]), [])
  assert.deepEqual(effortWarnings([route('default', 'p', 'flash', 'high')], [{ provider: 'p', model: 'flash', efforts: ['low'] }]), [])
})

test('重新读取会话时四种模式分别保留模型',async()=>{
  const {call}=setup()
  const choices={economy:'flash',balanced:'m4',engineering:'any-model',custom:'flash'}
  for(const [mode,model] of Object.entries(choices)){
    await call(mode==='balanced'?'enable':'save',{...config([route('supervisor','p','m4'),route('default','p',model)]),mode})
  }
  const state=await call('get')
  assert.equal(state.activeConfig.mode,'balanced')
  assert.equal(state.config.mode,'custom')
  for(const [mode,model] of Object.entries(choices))assert.equal(state.savedModes[mode].routes[1].model,model)
})

test('生效配置不得覆盖同名较新草稿，跨预设保存并清除缓存后仍独立',async()=>{
  const {call}=setup()
  const preset=(mode,steps)=>({version:1,mode,routes:[route('supervisor','p','m4'),{...route('default','p','flash'),max_steps:steps}]})
  await call('enable',preset('economy',5))
  for(const [mode,steps] of [['economy',11],['balanced',12],['engineering',13]])await call('save',preset(mode,steps))
  db.clearStateCache()
  const state=await call('get')
  assert.equal(state.activeConfig.routes[1].max_steps,5)
  assert.equal(state.config.mode,'engineering')
  assert.deepEqual(['economy','balanced','engineering'].map(k=>state.savedModes[k].routes[1].max_steps),[11,12,13])
})
