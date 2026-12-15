// 回归：升级前只在会话配置里存过的预设，补写进全局设置（只补空缺，不覆盖全局已有值）。
// 单独一个文件：需要干净的 SUPERVISOR_HOME，避免被其它用例写过的全局预设影响。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-global-presets-backfill-'))
process.env.SUPERVISOR_HOME = HOME
const { installMode } = await import('../src/routes.mjs')
const { unwrapCommandReply } = await import('../src/reply.mjs')
const db = await import('../src/store.mjs')
test.after?.(() => rmSync(HOME, { recursive: true, force: true }))

function setup() {
  let command
  const models = [{ id: 'm4' }, { id: 'flash', reasoning: { efforts: [{ id: 'low' }] } }]
  const agent = { session: { id: 'gpb-' + Math.random().toString(36).slice(2, 8) }, options: { provider: 'p', model: 'm4' }, status: 'idle',
    model: { current: () => agent.options, select: s => { agent.options = s } } }
  const ctx = {
    llm: { listProviders: () => [{ id: 'p' }], listModels: async () => models, resolveCallConfig: async () => {} },
    sessionController: { agents: { serializeImageAdmission: (_, fn) => fn() } },
    inject: (_, fn) => fn({ commands: { register: spec => { command = spec } } }),
  }
  installMode(ctx, async (a, opts = {}) => {
    await db.saveSettings({ enabled: true })
    await db.registerSession({ sessionId: a.session.id, cwd: '', title: 'gpb' })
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

test('旧会话里已存的预设补写进全局，且不覆盖全局已有值', async () => {
  const legacy = setup()
  db.saveSessionConfig({ ...db.loadSessionConfig(legacy.agent.session.id), routingModes: { economy: preset('economy', 55), balanced: preset('balanced', 66) } })
  await db.saveGlobalRoutingModes({ balanced: preset('balanced', 99) })
  await legacy.call('get')
  const settings = db.loadSettings().routingModes
  assert.equal(settings.economy.routes[1].max_steps, 55) // 全局空缺 → 补写
  assert.equal(settings.balanced.routes[1].max_steps, 99) // 全局已有 → 不覆盖
  const fresh = setup()
  assert.equal((await fresh.call('get')).savedModes.economy.routes[1].max_steps, 55)
})
