import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('.', import.meta.url))
const home = mkdtempSync(path.join(root, 'sandbox-wait-guard-'))
process.env.SUPERVISOR_HOME = home
after(() => {
  assert.equal(path.dirname(home), path.resolve(root))
  assert.match(path.basename(home), /^sandbox-wait-guard-\w{6}$/)
  rmSync(home, { recursive: true })
})

const { apply } = await import('../index.js')
const db = await import('../src/store.mjs')

/** 模拟 DSH 重启前已写入的 supervisor 行：不调用 supervisor_enable。 */
async function seedSupervisor(id, { enabled = true } = {}) {
  if (!db.loadRegistry().sessions[id]) await db.registerSession({ sessionId: id, cwd: root, title: `seed ${id}` })
  await db.setSessionFlags(id, { supervisor: true, enabled, label: 'seeded' })
}

/**
 * 假 ctx：插件级 tools.guard 与 agent 作用域 tools.guard 分开捕获，
 * 两者共用同一个 handler 列表模型，才能验证“不会塌到 global”。
 */
function fixture({ live = [] } = {}) {
  const tools = {}, warnings = [], handlers = new Map(), agentObjects = new Map()
  const globalGuards = [], agentGuards = new Map()
  let registrations = 0, disposals = 0

  // 先建 agent 对象再 apply：agents.list() 返回的“已存活会话”要在插件初始化时就可扫到。
  const makeAgent = id => {
    if (!agentObjects.has(id)) {
      const guards = []
      const toolsService = {
        guard(handler) {
          registrations++
          guards.push(handler)
          let active = true
          return () => {
            if (!active) return
            active = false
            disposals++
            const index = guards.indexOf(handler)
            if (index >= 0) guards.splice(index, 1)
          }
        },
      }
      agentGuards.set(id, guards)
      agentObjects.set(id, { session: { id, meta: {} }, ctx: { tools: toolsService } })
    }
    return agentObjects.get(id)
  }

  const ctx = {
    inject(_, use) { use(ctx) },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {}
    },
    logger: { warn: value => warnings.push(value) },
    tools: {
      register(tool) { tools[tool.name] = tool },
      guard(handler) {
        globalGuards.push(handler)
        let active = true
        return () => {
          if (!active) return
          active = false
          const index = globalGuards.indexOf(handler)
          if (index >= 0) globalGuards.splice(index, 1)
        }
      },
    },
    systemPrompt: { section() { return () => {} } },
    agents: { get: () => null, list: () => live.map(makeAgent) },
    subagents: { startActivation: () => ({ result: new Promise(() => {}) }) },
  }
  apply(ctx, { watch: false })

  const context = id => ({ agent: makeAgent(id) })
  const call = (key, args = {}, who = 's1') => tools[`supervisor_${key}`].execute(args, context(who))
  const runAgentGuards = (id, name) => {
    for (const guard of agentGuards.get(id) || []) {
      const result = guard({ name })
      if (result !== undefined) return result
    }
    return undefined
  }
  const runGlobalGuards = name => {
    for (const guard of globalGuards) {
      const result = guard({ name })
      if (result !== undefined) return result
    }
    return undefined
  }
  const emit = (event, payload) => {
    for (const handler of handlers.get(event) || []) handler(payload)
  }
  return {
    tools, warnings, ctx, call, context, emit, globalGuards, agentGuards,
    runAgentGuards, runGlobalGuards,
    get registrations() { return registrations },
    get disposals() { return disposals },
    liveAgentGuards: id => (agentGuards.get(id) || []).length,
  }
}

test('activate 后 wait_agent 被 agent 作用域 guard 拒绝，其他工具放行', async () => {
  const f = fixture()
  await f.call('enable', {}, 's1')
  assert.equal(f.liveAgentGuards('s1'), 1)
  const denial = f.runAgentGuards('s1', 'wait_agent')
  assert.equal(typeof denial, 'string')
  assert.match(denial, /wait_agent/)
  assert.match(denial, /supervisor_status/)
  assert.match(denial, /supervisor_check_report/)
  assert.equal(f.runAgentGuards('s1', 'supervisor_dispatch'), undefined)
  assert.equal(f.runAgentGuards('s1', 'review_sessions'), undefined)
  // 没有塌进插件级 global guard：否则子代理的 wait_agent 也会被关掉。
  assert.equal(f.runGlobalGuards('wait_agent'), undefined)
  assert.deepEqual(f.warnings, [])
})

test('重复 enable 只保留一个 guard，disable 释放，再 enable 重建', async () => {
  const f = fixture()
  await f.call('enable', {}, 's2')
  assert.equal(f.registrations, 1)
  assert.equal(f.liveAgentGuards('s2'), 1)
  await f.call('enable', {}, 's2')
  assert.equal(f.registrations, 2)
  assert.equal(f.disposals, 1)
  assert.equal(f.liveAgentGuards('s2'), 1)
  assert.match(f.runAgentGuards('s2', 'wait_agent'), /主管会话禁止使用 wait_agent/)
  await f.call('enable', { enabled: false }, 's2')
  assert.equal(f.liveAgentGuards('s2'), 0)
  assert.equal(f.disposals, 2)
  assert.equal(f.runAgentGuards('s2', 'wait_agent'), undefined)
  await f.call('enable', {}, 's2')
  assert.equal(f.registrations, 3)
  assert.equal(f.liveAgentGuards('s2'), 1)
  assert.deepEqual(f.warnings, [])
})

test('agent 作用域 ctx 缺失时降级告警，enable 仍成功', async () => {
  const f = fixture()
  const result = await f.tools.supervisor_enable.execute({}, { agent: { session: { id: 's3' } } })
  assert.equal(result.enabled, true)
  assert.equal(result.session_id, 's3')
  assert.match(f.warnings.at(-1), /wait_agent 屏蔽注册失败.*guard 不可用/)
})

test('现有 Jin 团队工具全局 guard 仍拒绝，其他工具放行', () => {
  const f = fixture()
  for (const tool of ['orchestrator_handoff', 'orchestrator_handback', 'team_delegate']) {
    const denial = f.runGlobalGuards(tool)
    assert.equal(typeof denial, 'string')
    assert.match(denial, /Jin-Ultra/)
  }
  assert.equal(f.runGlobalGuards('supervisor_dispatch'), undefined)
})

test('DSH 重启后 registry 已有主管行：agent/created 自动挂载 guard，无需 supervisor_enable', async () => {
  const id = 'restart-1'
  await seedSupervisor(id)
  const f = fixture()
  assert.equal(f.liveAgentGuards(id), 0)
  f.emit('agent/created', { agent: f.context(id).agent, source: 'resume' })
  assert.equal(f.liveAgentGuards(id), 1)
  assert.match(f.runAgentGuards(id, 'wait_agent'), /主管会话禁止使用 wait_agent/)
  // 子代理（registry 无 supervisor 行）的 wait_agent 不受影响。
  f.emit('agent/created', { agent: f.context('restart-1-child').agent, source: 'create' })
  assert.equal(f.liveAgentGuards('restart-1-child'), 0)
  // 幂等：同一 agent 重复 created 不重复注册。
  f.emit('agent/created', { agent: f.context(id).agent, source: 'resume' })
  assert.equal(f.registrations, 1)
  assert.equal(f.liveAgentGuards(id), 1)
  assert.equal(f.runGlobalGuards('wait_agent'), undefined)
  assert.deepEqual(f.warnings, [])
})

test('dispatch 在 registry 已有主管行时补装 guard（不调 supervisor_enable）', async () => {
  const id = 'restart-2'
  await seedSupervisor(id)
  const f = fixture()
  const result = await f.call('dispatch', { task: '只读核对一下现状' }, id)
  assert.equal(result.status, 'dispatched')
  assert.equal(f.liveAgentGuards(id), 1)
  assert.match(f.runAgentGuards(id, 'wait_agent'), /主管会话禁止使用 wait_agent/)
  assert.equal(f.runGlobalGuards('wait_agent'), undefined)
  assert.deepEqual(f.warnings, [])
})

test('插件晚于会话恢复加载：apply 时扫描已存活 agent 补装 guard', async () => {
  const id = 'restart-3'
  await seedSupervisor(id)
  const f = fixture({ live: [id] })
  assert.equal(f.liveAgentGuards(id), 1)
  assert.match(f.runAgentGuards(id, 'wait_agent'), /主管会话禁止使用 wait_agent/)
})

test('registry 行 enabled=false 时自动挂载不生效', async () => {
  const id = 'restart-4'
  await seedSupervisor(id, { enabled: false })
  const f = fixture()
  f.emit('agent/created', { agent: f.context(id).agent, source: 'resume' })
  assert.equal(f.liveAgentGuards(id), 0)
  assert.equal(f.runAgentGuards(id, 'wait_agent'), undefined)
})

test('agent/disposed 释放 guard，后续 wait_agent 不再被本地拒绝', async () => {
  const f = fixture()
  await f.call('enable', {}, 's5')
  assert.equal(f.liveAgentGuards('s5'), 1)
  f.emit('agent/disposed', { agent: { session: { id: 's5' } } })
  assert.equal(f.liveAgentGuards('s5'), 0)
  assert.equal(f.disposals, 1)
  assert.equal(f.runAgentGuards('s5', 'wait_agent'), undefined)
  assert.deepEqual(f.warnings, [])
})
