// 回归：某会话保存的主管预设写入全局设置，新建会话直接沿用，不再回退到内置模板。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-global-presets-'))
process.env.SUPERVISOR_HOME = HOME
const { installMode } = await import('../src/routes.mjs')
const { unwrapCommandReply } = await import('../src/reply.mjs')
const db = await import('../src/store.mjs')
test.after?.(() => rmSync(HOME, { recursive: true, force: true }))

function setup() {
  let command
  const models = [{ id: 'm4' }, { id: 'flash', reasoning: { efforts: [{ id: 'low' }] } }]
  const agent = { session: { id: 'gp-' + Math.random().toString(36).slice(2, 8) }, options: { provider: 'p', model: 'm4' }, status: 'idle',
    model: { current: () => agent.options, select: s => { agent.options = s } } }
  const ctx = {
    llm: { listProviders: () => [{ id: 'p' }], listModels: async () => models, resolveCallConfig: async () => {} },
    sessionController: { agents: { serializeImageAdmission: (_, fn) => fn() } },
    inject: (_, fn) => fn({ commands: { register: spec => { command = spec } } }),
  }
  installMode(ctx, async (a, opts = {}) => {
    await db.saveSettings({ enabled: true })
    await db.registerSession({ sessionId: a.session.id, cwd: '', title: 'gp' })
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
const route = (id, provider, model, extra = {}) => ({ id, description: id, enabled: true, provider, model, reasoning_effort: '', max_tokens: 1000, max_steps: 8, max_minutes: 5, ...extra })
const preset = (mode, steps) => ({ version: 1, mode, routes: [route('supervisor', 'p', 'm4'), route('default', 'p', 'flash', { max_steps: steps })] })

test('会话内保存的四种预设写入全局设置', async () => {
  const { call } = setup()
  for (const [mode, steps] of [['economy', 11], ['balanced', 12], ['engineering', 13], ['custom', 14]]) {
    const got = await call('save', preset(mode, steps))
    assert.equal(got.globalSaved, true)
  }
  const settings = db.loadSettings()
  assert.deepEqual(['economy', 'balanced', 'engineering', 'custom'].map(k => settings.routingModes[k]?.routes[1].max_steps), [11, 12, 13, 14])
})

test('新建会话直接看到全局预设，且会话内保存覆盖同名全局预设', async () => {
  const first = setup()
  await first.call('save', preset('economy', 21))
  const fresh = setup() // 全新 sessionId，会话配置里没有任何 routingModes
  assert.equal(db.loadSessionConfig(fresh.agent.session.id).routingModes, undefined)
  const state = await fresh.call('get')
  assert.equal(state.savedModes.economy.routes[1].max_steps, 21)
  assert.equal(state.config.mode, 'economy')
  await fresh.call('save', preset('economy', 33))
  assert.equal(db.loadSettings().routingModes.economy.routes[1].max_steps, 33)
  const other = setup()
  assert.equal((await other.call('get')).savedModes.economy.routes[1].max_steps, 33)
})

test('写入规则/开关类设置不得清空全局预设', async () => {
  const { call } = setup()
  await call('save', preset('balanced', 44))
  db.saveSettings({ enabled: true, directive: 'x' })
  await db.updateSettings(cur => ({ ...cur, globalRules: ['r1'] }))
  assert.equal(db.loadSettings().routingModes.balanced.routes[1].max_steps, 44)
})

