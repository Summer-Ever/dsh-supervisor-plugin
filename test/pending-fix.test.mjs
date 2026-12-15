// pending 堆积修复的回归测试（独立文件，不改动任何现有 test 文件）。
// 覆盖三条：① 投递失败后 pending 不再永久堆积；② 已关闭记录不进 pending；③ 重试有上限。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// 先固定 SUPERVISOR_HOME，避免污染真实 ~/.dsh/supervisor 状态。
const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-pending-fix-'))
process.env.SUPERVISOR_HOME = HOME
process.env.SUPERVISOR_DELEGATION_TIMEOUT_MS = '1000'
process.env.SUPERVISOR_RUNTIME_ALERT_DELAY_MS = '20'
process.env.SUPERVISOR_RUNTIME_ALERT_COOLDOWN_MS = '0'
process.env.SUPERVISOR_CALLBACK_MAX_ATTEMPTS = '3'
process.env.SUPERVISOR_CALLBACK_RETRY_DELAY_MS = '5'

const { apply } = await import('../index.js')
const subordinates = await import('../src/subordinates.mjs')
const { scanOnce } = await import('../src/watch-loop.mjs')
const store = await import('../src/store.mjs')
// 夹具身份准备（仅会话身份，不改任何断言）：SUPERVISOR_EXEC 的 sup-1 需具备主管身份，
// 新的调用者授权守卫才会放行 supervisor_dispatch / supervisor_status。
await store.registerSession({ sessionId: 'sup-1', cwd: 'C:/tmp', title: '测试主管' })
await store.setSessionFlags('sup-1', { supervisor: true, enabled: true })

after(() => {
  rmSync(HOME, { recursive: true, force: true })
})

const SUPERVISOR_EXEC = {
  agent: {
    session: { id: 'sup-1', meta: { cwd: 'C:/tmp', title: '测试主管' } },
    options: {},
  },
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeActivation(spec) {
  const d = deferred()
  return {
    spec,
    result: d.promise,
    disposed: false,
    resolve: d.resolve,
    reject: d.reject,
    async dispose() {
      this.disposed = true
    },
  }
}

function createHarness() {
  const handlers = new Map()
  const tools = new Map()
  const agents = new Map()
  const activations = []

  const ctx = {
    agents: {
      get(id) {
        return agents.get(String(id))
      },
    },
    subagents: {
      async startActivation(spec) {
        const activation = makeActivation(spec)
        activations.push(activation)
        return activation
      },
    },
    inject(_deps, callback) {
      callback({
        tools: {
          register(spec) {
            tools.set(spec.name, spec)
            return () => {}
          },
        },
        systemPrompt: {
          section() {
            return () => {}
          },
        },
      })
    },
    effect(fn) {
      return fn()
    },
    on(event, handler) {
      const list = handlers.get(event) || []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  }

  apply(ctx, { watch: false })

  return { ctx, tools, agents, activations }
}

/**
 * 投递一直失败的主管代理：followup 抛错，deliverToAgent 会吞掉异常并返回 false。
 * succeedAt 表示第几次尝试开始成功（Infinity = 永远失败）。
 */
function failingAgent(counter, succeedAt = Infinity) {
  return {
    status: 'idle',
    followup() {
      counter.attempts += 1
      if (counter.attempts < succeedAt) throw new Error('投递抛错（模拟主管会话不可用）')
    },
  }
}

async function waitFor(condition, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return false
}

async function dispatch(harness, args = { task: '测试任务', label: '测试任务' }) {
  return harness.tools.get('supervisor_dispatch').execute(args, SUPERVISOR_EXEC)
}

test('投递失败后 pending 不再永久堆积：finalizeChild 收口为投递失败，watchdog 不再追查', async () => {
  const harness = createHarness()
  const counter = { attempts: 0 }
  harness.agents.set('sup-1', failingAgent(counter))
  const dispatched = await dispatch(harness)

  harness.activations[0].resolve({ output: [{ type: 'text', text: '结果无人接收' }], stopReason: 'completed' })
  assert.equal(
    await waitFor(() => subordinates.loadSubordinateRaw(dispatched.child_id)?.callbackFailed === true),
    true,
    '投递失败后必须收口成 callbackFailed，而不是一直停在 callbackPending',
  )

  const raw = subordinates.loadSubordinateRaw(dispatched.child_id)
  assert.ok(raw.closedAt > 0, '记录已关闭')
  assert.equal(raw.callbackPending, false, '投递失败不得继续标记为「待投递」')
  assert.equal(raw.callbackFailed, true)
  assert.match(raw.callbackError, /投递失败/)
  assert.equal(raw.callbackAttempts, 3)
  assert.ok(raw.callbackFailedAt > 0)

  // pending 不再堆积：无论历史标记如何，已关闭记录都不算待办。
  assert.equal(
    subordinates.pendingFor('sup-1').some((item) => item.subordinate === dispatched.child_id),
    false,
  )
  const status = await harness.tools.get('supervisor_status').execute({}, SUPERVISOR_EXEC)
  assert.equal(status.pending, 0, 'supervisor_status.pending 不得再被这条记录钉住')
  assert.equal(status.tasks.some((item) => item.child_id === dispatched.child_id), false)

  const scan = scanOnce(Date.now())
  const plan = scan.plans.find((item) => item.supervisor === 'sup-1')
  assert.ok(
    !plan || !plan.pending.some((item) => item.subordinate === dispatched.child_id),
    'watchdog 不应再为这条已关闭记录开检查单',
  )
})

test('已关闭记录不进 pending（即使历史记录仍带 callbackPending=true）', () => {
  const now = Date.now()
  subordinates.registerSubordinate({
    sessionId: 'child-open',
    supervisor: 'sup-pending',
    title: '未关闭任务',
    task: 't',
    dispatchedAt: now,
  })
  subordinates.registerSubordinate({
    sessionId: 'child-closed',
    supervisor: 'sup-pending',
    title: '已关闭任务',
    task: 't',
    dispatchedAt: now,
  })
  subordinates.closeSubordinate('child-closed', 'completed')
  // 修复前遗留的坏状态：已关闭 + callbackPending 未清，正是它把记录永久钉在 pending 里。
  subordinates.updateSubordinate('child-closed', {
    callbackPending: true,
    callbackFailed: true,
    callbackError: '历史投递失败',
  })

  const pending = subordinates.pendingFor('sup-pending')
  assert.deepEqual(pending.map((item) => item.subordinate), ['child-open'])
  assert.equal(
    subordinates.loadSubordinateRaw('child-closed').callbackPending,
    true,
    '记录本身保留标记便于追查，但不再进入 pending',
  )
})

test('汇报投递失败同样收口：已关闭记录不留 callbackPending，也不再出现在默认列表', async () => {
  const harness = createHarness()
  const counter = { attempts: 0 }
  harness.agents.set('sup-1', failingAgent(counter))
  const dispatched = await dispatch(harness)
  const childExec = { agent: { session: { id: dispatched.child_id, meta: {} }, options: {} } }

  const reported = await harness.tools
    .get('supervisor_report')
    .execute({ outcome: 'done', summary: '已交付' }, childExec)
  assert.equal(reported.ok, true)

  const raw = subordinates.loadSubordinateRaw(dispatched.child_id)
  assert.ok(raw.closedAt > 0)
  assert.equal(raw.callbackPending, false)
  assert.equal(raw.callbackFailed, true)
  assert.match(raw.callbackError, /汇报投递失败/)
  assert.equal(subordinates.pendingFor('sup-1').length, 0)
  const status = await harness.tools.get('supervisor_status').execute({}, SUPERVISOR_EXEC)
  assert.equal(status.pending, 0)
  assert.equal(status.tasks.some((item) => item.child_id === dispatched.child_id), false)
})

test('重试有上限：前两次失败后第三次成功即收口；一直失败也只投 3 次', async () => {
  // 第三次成功：重试确实发生，且成功后收口为已投递。
  const ok = createHarness()
  const counter = { attempts: 0 }
  ok.agents.set('sup-1', failingAgent(counter, 3))
  const dispatched = await dispatch(ok)
  ok.activations[0].resolve({ output: [], stopReason: 'completed' })
  assert.equal(
    await waitFor(() => subordinates.loadSubordinateRaw(dispatched.child_id)?.callbackAt > 0),
    true,
  )
  const raw = subordinates.loadSubordinateRaw(dispatched.child_id)
  assert.equal(counter.attempts, 3, '前两次失败后重试，第三次成功')
  assert.equal(raw.callbackPending, false)
  assert.equal(raw.callbackFailed, false)
  assert.equal(raw.callbackAttempts, 3)

  // 一直失败：尝试次数被上限钉死，不会无限重投。
  const stuck = createHarness()
  const stuckCounter = { attempts: 0 }
  stuck.agents.set('sup-1', failingAgent(stuckCounter))
  const stuckChild = await dispatch(stuck)
  stuck.activations[0].resolve({ output: [], stopReason: 'completed' })
  assert.equal(
    await waitFor(() => subordinates.loadSubordinateRaw(stuckChild.child_id)?.callbackFailed === true),
    true,
  )
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(stuckCounter.attempts, 3, '尝试次数不得超过上限')
  assert.equal(subordinates.loadSubordinateRaw(stuckChild.child_id).callbackAttempts, 3)
})
