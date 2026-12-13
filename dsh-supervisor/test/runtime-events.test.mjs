// 运行时异常监听集成测试：用 fake ctx / fake activation 驱动 index.js 的 apply()。
// 先固定 SUPERVISOR_HOME，避免污染真实 ~/.dsh/supervisor 状态。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-runtime-'))
process.env.SUPERVISOR_HOME = HOME
process.env.SUPERVISOR_DELEGATION_TIMEOUT_MS = '1000'
process.env.SUPERVISOR_RUNTIME_ALERT_DELAY_MS = '20'
process.env.SUPERVISOR_RUNTIME_ALERT_COOLDOWN_MS = '0'

const { apply } = await import('../index.js')
const store = await import('../src/store.mjs')
const subordinates = await import('../src/subordinates.mjs')
const { scanOnce } = await import('../src/watch-loop.mjs')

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
  const activation = {
    spec,
    result: d.promise,
    disposed: false,
    resolve: d.resolve,
    reject: d.reject,
    async dispose() {
      activation.disposed = true
    },
  }
  return activation
}

function capacityError() {
  const error = new Error('subagent limit reached (active child limit: 1)')
  error.code = 'ACTIVATION_LIMIT_REACHED'
  return error
}

function makeExec(sessionId, title = '测试主管') {
  return { agent: { session: { id: sessionId, meta: { cwd: 'C:/tmp', title } }, options: {} } }
}

function createHarness({ startActivationImpl, config = {}, listDescendants } = {}) {
  const handlers = new Map()
  const tools = new Map()
  const messages = []
  const agents = new Map()
  const activations = []
  let started = 0

  const supervisor = {
    status: 'idle',
    followup(message) {
      messages.push({ channel: 'followup', message })
    },
    steer(message) {
      messages.push({ channel: 'steer', message })
    },
  }
  agents.set('sup-1', supervisor)

  const ctx = {
    agents: {
      get(id) {
        return agents.get(String(id))
      },
    },
    subagents: {
      async startActivation(spec) {
        const index = started
        started += 1
        const activation = startActivationImpl
          ? await startActivationImpl({ index, spec, makeActivation })
          : makeActivation(spec)
        activations.push(activation)
        return activation
      },
      // 只有显式提供时才暴露 listDescendants，模拟不同宿主版本。
      ...(listDescendants ? { listDescendants } : {}),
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

  apply(ctx, { watch: false, ...config })

  return {
    ctx,
    tools,
    messages,
    supervisor,
    agents,
    activations,
    emit(event, ...args) {
      for (const handler of handlers.get(event) || []) handler(...args)
    },
  }
}

function texts(harness) {
  return harness.messages.map((item) => item.message.content[0].text)
}

function alerts(harness) {
  return texts(harness).filter((text) => text.includes('<supervisor-alert>'))
}

function callbacks(harness) {
  return texts(harness).filter((text) => text.includes('<supervisor-callback>'))
}

async function waitFor(condition, timeoutMs = 1000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

function tick(ms = 50) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function dispatch(harness, args = { task: '测试任务', label: '测试任务' }) {
  return harness.tools.get('supervisor_dispatch').execute(args, SUPERVISOR_EXEC)
}

test('正常 result 完成：恰好一条 done 回调，随后 idle/disposed 不误报', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  const activation = harness.activations[0]

  // 完成前先收到 idle/disposed 瞬时事件，result 结算时应取消延迟复核，避免误报。
  harness.emit('agent/status', { agent: { id: dispatched.child_id }, status: 'idle' })
  harness.emit('agent/disposed', { agent: { id: dispatched.child_id } })
  activation.resolve({ output: [{ type: 'text', text: '全部完成' }], stopReason: 'completed' })
  assert.equal(await waitFor(() => callbacks(harness).length === 1), true)

  const callback = callbacks(harness)[0]
  assert.match(callback, /<supervisor-callback>/)
  assert.match(callback, /状态：done/)
  assert.match(callback, /全部完成/)

  // 正常完成后宿主仍可能发 idle / disposed；active 已清理，不能误报异常。
  harness.emit('agent/status', { agent: { id: dispatched.child_id }, status: 'idle' })
  harness.emit('agent/disposed', { agent: { id: dispatched.child_id } })
  await tick(60)
  assert.equal(callbacks(harness).length, 1)
  assert.equal(alerts(harness).length, 0)
})

test('activation.result reject：一条 failed 回调', async () => {
  const harness = createHarness()
  await dispatch(harness)
  harness.activations[0].reject(new Error('启动后崩溃'))

  assert.equal(await waitFor(() => callbacks(harness).length === 1), true)
  const callback = callbacks(harness)[0]
  assert.match(callback, /状态：failed \/ error/)
  assert.match(callback, /启动后崩溃/)
  assert.equal(alerts(harness).length, 0)
})

test('agent/error：主管收到 supervisor-alert，状态可见 runtimeIssue，检查单可回报', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  harness.agents.set(dispatched.child_id, { id: dispatched.child_id, status: 'running' })

  harness.emit('agent/error', {
    agent: { id: dispatched.child_id },
    turn: 1,
    step: 2,
    error: new Error('model exploded'),
  })

  assert.equal(await waitFor(() => alerts(harness).length === 1), true)
  const alert = alerts(harness)[0]
  assert.match(alert, /<supervisor-alert>/)
  assert.ok(alert.includes(dispatched.child_id))
  assert.match(alert, /事件类型：agent\/error/)
  assert.match(alert, /异常类型：agent-error/)
  assert.match(alert, /model exploded/)
  assert.match(alert, /supervisor_status/)
  assert.match(alert, /supervisor_check_report/)
  assert.match(alert, /supervisor_cancel/)

  const status = await harness.tools.get('supervisor_status').execute({ child_id: dispatched.child_id }, SUPERVISOR_EXEC)
  assert.equal(status.runtimeKind, 'agent-error')
  assert.match(status.runtimeIssue, /model exploded/)
  assert.ok(status.runtimeIssueAt > 0)

  const cfg = store.loadSessionConfig('sup-1')
  const check = (cfg.checks || []).find((item) => item.subordinate === dispatched.child_id && item.kind === 'agent-error')
  assert.ok(check)
  assert.equal(check.source, 'runtime')
  assert.match(alert, new RegExp(check.id))

  const listed = await harness.tools.get('supervisor_status').execute({}, SUPERVISOR_EXEC)
  assert.ok(listed.checks.some((item) => item.check_id === check.id))

  const reported = await harness.tools.get('supervisor_check_report').execute(
    { check_id: check.id, outcome: 'resumed', note: '已核查' },
    SUPERVISOR_EXEC,
  )
  assert.equal(reported.ok, true)
  const resolved = store.loadSessionConfig('sup-1').checks.find((item) => item.id === check.id)
  assert.ok(resolved.resolvedAt > 0)
  assert.equal(resolved.outcome, 'resumed')

  harness.activations[0].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('agent/status idle 后仍 active：延迟复核后收到空闲未汇报告警', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  harness.agents.set(dispatched.child_id, { id: dispatched.child_id, status: 'idle' })

  harness.emit('agent/status', { agent: { id: dispatched.child_id }, status: 'idle' })
  assert.equal(await waitFor(() => alerts(harness).length === 1), true)

  const alert = alerts(harness)[0]
  assert.ok(alert.includes(dispatched.child_id))
  assert.match(alert, /空闲但未汇报/)
  assert.match(alert, /idle-unreported/)

  const status = await harness.tools.get('supervisor_status').execute({ child_id: dispatched.child_id }, SUPERVISOR_EXEC)
  assert.equal(status.runtimeKind, 'idle-unreported')
  assert.match(status.runtimeIssue, /空闲但未汇报/)

  harness.activations[0].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('agent/disposed 且仍未结算：延迟复核后收到 dispose 告警', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)

  harness.emit('agent/disposed', { agent: { id: dispatched.child_id } })
  await tick(5)
  assert.equal(alerts(harness).length, 0, '延迟窗口内不应立即误报')
  assert.equal(await waitFor(() => alerts(harness).length === 1), true)

  const alert = alerts(harness)[0]
  assert.ok(alert.includes(dispatched.child_id))
  assert.match(alert, /已 dispose/)
  assert.match(alert, /disposed/)

  const status = await harness.tools.get('supervisor_status').execute({ child_id: dispatched.child_id }, SUPERVISOR_EXEC)
  assert.equal(status.runtimeKind, 'disposed')
  assert.match(status.runtimeIssue, /dispose/)

  harness.activations[0].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('session/event tool/result error：不产生 supervisor-alert、检查单或回调', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)

  // 普通工具错误（SearchError / FsError / MCP 失败等）与 AbortError 都属于子代理内部执行细节。
  harness.emit('session/event', { id: dispatched.child_id }, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'call-1' },
      error: { name: 'SearchError', code: 'SEARCH_FAILED', reason: '搜索服务暂时不可用' },
    },
  })
  harness.emit('session/event', { id: dispatched.child_id }, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 2,
      message: { role: 'tool', toolCallId: 'call-abort' },
      error: { name: 'AbortError', code: 'ABORTED', reason: 'ABORTED' },
    },
  })
  await tick(80)
  assert.equal(alerts(harness).length, 0, 'tool/result 错误不得产生 supervisor-alert')
  assert.equal(callbacks(harness).length, 0, 'tool/result 错误不得产生完成回调')

  const status = await harness.tools.get('supervisor_status').execute({ child_id: dispatched.child_id }, SUPERVISOR_EXEC)
  assert.equal(status.runtimeKind, undefined, 'tool/result 错误不得写 runtimeKind')
  const cfg = store.loadSessionConfig('sup-1')
  assert.equal((cfg.checks || []).filter((check) => check.subordinate === dispatched.child_id).length, 0, 'tool/result 错误不得生成检查单')

  // 子代理正常结束仍应产生且只产生一条完成回调。
  harness.activations[0].resolve({ output: [], stopReason: 'completed' })
  assert.equal(await waitFor(() => callbacks(harness).length === 1), true)
  assert.match(callbacks(harness)[0], /状态：done/)
})

test('supervisor_cancel：取消后结果结算不产生重复完成回调', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  const activation = harness.activations[0]

  const canceled = await harness.tools.get('supervisor_cancel').execute({ child_id: dispatched.child_id }, SUPERVISOR_EXEC)
  assert.equal(canceled.ok, true)
  assert.equal(canceled.status, 'canceled')
  assert.equal(activation.disposed, true)

  activation.resolve({ output: [{ type: 'text', text: '迟到的完成' }], stopReason: 'completed' })
  await tick()
  assert.equal(callbacks(harness).length, 0)
  assert.equal(alerts(harness).length, 0)
})

test('容量上限：回收最早的空闲子代理后重试新派发', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) {
        const error = new Error('subagent capacity reached')
        error.code = 'ACTIVATION_LIMIT_REACHED'
        throw error
      }
      return create(spec)
    },
  })

  const first = await dispatch(harness, { task: '旧的空闲任务', label: '旧的空闲任务' })
  // 让第一个子代理处于可回收状态：idle 且 inbox 为空。
  harness.agents.set(first.child_id, {
    id: first.child_id,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
  })

  const second = await dispatch(harness, { task: '新的任务', label: '新的任务' })
  assert.equal(second.ok, true)
  assert.equal(harness.activations.length, 2)
  assert.equal(harness.activations[0].disposed, true)

  const evicted = subordinates.loadSubordinateRaw(first.child_id)
  assert.equal(evicted.status, 'evicted')
  assert.equal(evicted.stopReason, 'evicted')
  assert.equal(evicted.closeReason, 'evicted')

  harness.activations[1].resolve({ output: [{ type: 'text', text: '新任务完成' }], stopReason: 'completed' })
  assert.equal(await waitFor(() => callbacks(harness).some((text) => text.includes('新任务完成'))), true)
})

test('supervisor_dispatch_batch 部分失败：failed 返回且成功项仍派发', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 0) throw new Error('startup boom')
      return create(spec)
    },
  })

  const result = await harness.tools.get('supervisor_dispatch_batch').execute(
    {
      tasks: [
        { task: '会失败的任务', label: '失败项' },
        { task: '会成功的任务', label: '成功项' },
      ],
    },
    SUPERVISOR_EXEC,
  )

  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].index, 0)
  assert.match(result.failed[0].error, /startup boom/)
  assert.equal(result.dispatched.length, 1)
  assert.equal(result.dispatched[0].index, 1)
  assert.equal(harness.activations.length, 1)
  assert.equal(callbacks(harness).length, 1)
  assert.match(callbacks(harness)[0], /状态：failed/)

  harness.activations[0].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('非终态汇报（running）不得吞掉后续 activation.result 的结算回调', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  const activation = harness.activations[0]

  // 子代理先汇报 running：这只是一次进度播报，不能占用「已回调」名额。
  const childExec = { agent: { session: { id: dispatched.child_id, meta: {} }, options: {} } }
  const reported = await harness.tools.get('supervisor_report').execute({ outcome: 'running', summary: '进行中' }, childExec)
  assert.equal(reported.ok, true)
  assert.equal(callbacks(harness).length, 1)
  assert.match(callbacks(harness)[0], /状态：running/)

  // 真正的结算仍然要到达主管，登记必须关闭。
  activation.resolve({ output: [{ type: 'text', text: '真正完成' }], stopReason: 'completed' })
  assert.equal(await waitFor(() => callbacks(harness).length === 2), true)
  assert.match(callbacks(harness)[1], /状态：done/)
  assert.match(callbacks(harness)[1], /真正完成/)

  const status = await harness.tools.get('supervisor_status').execute({}, SUPERVISOR_EXEC)
  assert.equal(status.pending, 0)
  assert.equal(status.tasks.length, 0)
})

test('终态汇报（done）之后 activation.result 不重复回调', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  const activation = harness.activations[0]
  const childExec = { agent: { session: { id: dispatched.child_id, meta: {} }, options: {} } }

  await harness.tools.get('supervisor_report').execute({ outcome: 'done', summary: '已交付' }, childExec)
  assert.equal(callbacks(harness).length, 1)

  activation.resolve({ output: [{ type: 'text', text: '重复文本' }], stopReason: 'completed' })
  await tick(80)
  assert.equal(callbacks(harness).length, 1)
})

test('回调投递失败：记录收口为投递失败（callbackPending=false），不再留在待处理列表', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  // 模拟主管会话暂不可用（宿主重启 / 会话关闭），回调无法送达。
  harness.agents.delete('sup-1')
  harness.activations[0].resolve({ output: [{ type: 'text', text: '结果无人接收' }], stopReason: 'completed' })

  // 有上限重试用尽后才收口，默认 3 次尝试 + 间隔，所以等待窗口要覆盖整个重投过程。
  assert.equal(
    await waitFor(() => subordinates.loadSubordinateRaw(dispatched.child_id)?.callbackFailed === true, 5000),
    true,
  )
  const raw = subordinates.loadSubordinateRaw(dispatched.child_id)
  assert.equal(raw.callbackPending, false, '投递失败不得继续标记为「待投递」')
  assert.equal(raw.callbackFailed, true)
  assert.match(raw.callbackError, /投递失败/)
  assert.ok(raw.closedAt > 0)
  const pending = subordinates.pendingFor('sup-1')
  assert.equal(
    pending.some((item) => item.subordinate === dispatched.child_id),
    false,
    '已关闭记录不再算待办，watchdog 不会为它反复开检查单',
  )
})

test('watchdog 超时：scanOnce 为未汇报任务生成检查单计划', () => {
  const now = Date.now()
  store.registerSession({ sessionId: 'sup-watch', cwd: '', title: 'watchdog 主管' })
  store.setSessionFlags('sup-watch', { supervisor: true, enabled: true })
  subordinates.registerSubordinate({
    sessionId: 'child-watch',
    supervisor: 'sup-watch',
    title: '超时任务',
    task: 't',
    dispatchedAt: now - 5000,
  })

  const scan = scanOnce(now)
  const entry = scan.plans.find((item) => item.supervisor === 'sup-watch')
  assert.ok(entry)
  assert.equal(entry.pending.length, 1)
  assert.equal(entry.plan.issue.length, 1)
  assert.equal(entry.plan.issue[0].subordinate, 'child-watch')
  assert.equal(entry.plan.issue[0].attempts, 1)
})

test('容量上限：多个空闲子代理时只回收最早创建的那个（FIFO）', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 2) throw capacityError()
      return create(spec)
    },
  })

  const first = await dispatch(harness, { task: '最早任务', label: '最早任务' })
  const second = await dispatch(harness, { task: '稍后任务', label: '稍后任务' })
  for (const item of [first, second]) {
    harness.agents.set(item.child_id, {
      id: item.child_id,
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
    })
  }

  const third = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(third.ok, true)
  assert.equal(harness.activations.length, 3)
  assert.equal(harness.activations[0].disposed, true, '最早创建的子代理应被回收')
  assert.equal(harness.activations[1].disposed, false, '较晚创建的空闲子代理不应被回收')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'evicted')
  assert.notEqual(subordinates.loadSubordinateRaw(second.child_id).status, 'evicted')

  harness.activations[2].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('容量上限：没有可回收的 idle 子代理时抛出原始错误，running/忙碌子代理不被 dispose', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 2) throw capacityError()
      return create(spec)
    },
  })

  const running = await dispatch(harness, { task: '运行中任务', label: '运行中任务' })
  const busy = await dispatch(harness, { task: '收件箱忙碌任务', label: '收件箱忙碌任务' })
  harness.agents.set(running.child_id, { id: running.child_id, status: 'running', inbox: { nextTurn: [], nextStep: [] } })
  // idle 但 inbox 非空：不得回收。
  harness.agents.set(busy.child_id, {
    id: busy.child_id,
    status: 'idle',
    inbox: { nextTurn: [{ id: 'msg-1' }], nextStep: [] },
  })

  await assert.rejects(
    () => dispatch(harness, { task: '新任务', label: '新任务' }),
    (error) => error?.code === 'ACTIVATION_LIMIT_REACHED',
  )
  assert.equal(harness.activations[0].disposed, false, 'running 子代理绝不能被 dispose')
  assert.equal(harness.activations[1].disposed, false, 'inbox 非空的子代理绝不能被 dispose')
  assert.equal(subordinates.loadSubordinateRaw(running.child_id).status, 'starting')
  assert.equal(subordinates.loadSubordinateRaw(running.child_id).closedAt, 0)
  assert.equal(subordinates.loadSubordinateRaw(busy.child_id).status, 'starting')
})

test('evictIdleOnCapacity:false：容量错误直接抛出，不回收任何空闲子代理', async () => {
  const harness = createHarness({
    config: { evictIdleOnCapacity: false },
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      return create(spec)
    },
  })

  const first = await dispatch(harness, { task: '空闲任务', label: '空闲任务' })
  harness.agents.set(first.child_id, { id: first.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })

  await assert.rejects(
    () => dispatch(harness, { task: '新任务', label: '新任务' }),
    (error) => error?.code === 'ACTIVATION_LIMIT_REACHED',
  )
  assert.equal(harness.activations.length, 1)
  assert.equal(harness.activations[0].disposed, false)
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'starting')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).closedAt, 0)
})

test('容量回收只考虑同一主管的 active 子代理，不碰其他主管的子代理', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      return create(spec)
    },
  })

  const otherExec = makeExec('sup-2', '其他主管')
  const other = await harness.tools.get('supervisor_dispatch').execute({ task: '其他主管的任务', label: '其他任务' }, otherExec)
  assert.equal(other.ok, true)
  harness.agents.set(other.child_id, { id: other.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })

  await assert.rejects(
    () => dispatch(harness, { task: '本主管的新任务', label: '本主管新任务' }),
    (error) => error?.code === 'ACTIVATION_LIMIT_REACHED',
  )
  assert.equal(harness.activations[0].disposed, false, '其他主管的空闲子代理绝不能被回收')
  assert.equal(subordinates.loadSubordinateRaw(other.child_id).status, 'starting')
  assert.equal(subordinates.loadSubordinateRaw(other.child_id).closedAt, 0)
})

test('回收记录 status:evicted：不产生完成回调，supervisor_status 可见且不可再取消/汇报', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      return create(spec)
    },
  })

  const first = await dispatch(harness, { task: '将被回收', label: '将被回收' })
  harness.agents.set(first.child_id, { id: first.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  const second = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(second.ok, true)
  assert.equal(callbacks(harness).length, 0, '回收本身不得发完成回调')

  // 回收后迟到的 activation.result 不能再产生完成回调。
  harness.activations[0].resolve({ output: [{ type: 'text', text: '迟到的完成' }], stopReason: 'completed' })
  await tick(80)
  assert.equal(callbacks(harness).length, 0)

  const evicted = subordinates.loadSubordinateRaw(first.child_id)
  assert.equal(evicted.status, 'evicted')
  assert.equal(evicted.closeReason, 'evicted')
  assert.equal(evicted.callbackPending, false)
  assert.equal(subordinates.pendingFor('sup-1').some((item) => item.subordinate === first.child_id), false)

  // 被回收记录已关闭：include_closed:true 时必须可见（默认列表只列未关闭任务）。
  const listed = await harness.tools.get('supervisor_status').execute({ include_closed: true }, SUPERVISOR_EXEC)
  const row = listed.tasks.find((item) => item.child_id === first.child_id)
  assert.ok(row, 'evicted 记录应在 include_closed 列表中可见')
  assert.equal(row.status, 'evicted')
  assert.equal(row.callbackPending, false)
  assert.equal(row.evicted, true)
  assert.equal(row.closed, true)

  // 单条查询同样暴露 evicted/closed/missing 语义：已关闭记录 runtime=missing 属正常。
  const one = await harness.tools.get('supervisor_status').execute({ child_id: first.child_id }, SUPERVISOR_EXEC)
  assert.equal(one.evicted, true)
  assert.equal(one.closed, true)
  assert.equal(one.callbackPending, false)

  // 已回收子代理残留的汇报/取消请求必须是无副作用的 no-op。
  const reported = await harness.tools.get('supervisor_report').execute(
    { outcome: 'done', summary: '迟到的完成汇报' },
    makeExec(first.child_id),
  )
  assert.equal(reported.ignored, true)
  assert.equal(reported.evicted, true)
  const canceled = await harness.tools.get('supervisor_cancel').execute({ child_id: first.child_id }, SUPERVISOR_EXEC)
  assert.equal(canceled.alreadyEvicted, true)
  assert.equal(canceled.status, 'evicted')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'evicted')
  assert.equal(callbacks(harness).length, 0)

  harness.activations[1].resolve({ output: [{ type: 'text', text: '新任务完成' }], stopReason: 'completed' })
  assert.equal(await waitFor(() => callbacks(harness).some((text) => text.includes('新任务完成'))), true)
})

test('回收时 dispose 失败：记录标记 eviction-failed 并继续回收下一个，派发仍成功', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 2) throw capacityError()
      const activation = create(spec)
      if (index === 0) {
        activation.dispose = async () => {
          activation.disposed = true
          throw new Error('dispose boom')
        }
      }
      return activation
    },
  })

  const first = await dispatch(harness, { task: '回收失败任务', label: '回收失败任务' })
  const second = await dispatch(harness, { task: '可回收任务', label: '可回收任务' })
  for (const item of [first, second]) {
    harness.agents.set(item.child_id, { id: item.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  }

  const third = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(third.ok, true, '第一个候选 dispose 失败后应继续回收下一个并派发成功')
  assert.equal(harness.activations[0].disposed, true)
  assert.equal(harness.activations[1].disposed, true)

  const failed = subordinates.loadSubordinateRaw(first.child_id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.stopReason, 'eviction-failed')
  assert.equal(failed.closeReason, 'eviction-failed')
  assert.match(callbacks(harness).join('\n'), /eviction-failed/)
  assert.equal(subordinates.loadSubordinateRaw(second.child_id).status, 'evicted')

  harness.activations[2].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('有活后代的子代理不回收：跳过并回收下一个空闲子代理', async () => {
  let firstId = ''
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 2) throw capacityError()
      return create(spec)
    },
    listDescendants: async (childId) => (childId === firstId ? [{ id: 'grand-1', kind: 'subagent' }] : []),
  })

  const first = await dispatch(harness, { task: '有后代的任务', label: '有后代的任务' })
  firstId = first.child_id
  const second = await dispatch(harness, { task: '无后代的任务', label: '无后代的任务' })
  for (const item of [first, second]) {
    harness.agents.set(item.child_id, { id: item.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  }

  const third = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(third.ok, true)
  assert.equal(harness.activations[0].disposed, false, '有活后代的子代理不能被回收')
  assert.equal(harness.activations[1].disposed, true)
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'starting')
  assert.equal(subordinates.loadSubordinateRaw(second.child_id).status, 'evicted')

  harness.activations[2].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('supervisor_dispatch 传递合法 cwd：spec.cwd 为解析后的绝对路径并写入登记', async () => {
  const harness = createHarness()
  const dir = path.join(HOME, 'cwd-ok')
  mkdirSync(dir, { recursive: true })

  const result = await dispatch(harness, { task: 'cwd 任务', label: 'cwd 任务', cwd: ` ${dir} ` })
  assert.equal(result.ok, true)
  assert.equal(harness.activations.at(-1).spec.cwd, path.resolve(dir))
  const row = subordinates.loadSubordinateRaw(result.child_id)
  assert.equal(row.cwd, path.resolve(dir))
  harness.activations.at(-1).resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('supervisor_dispatch 拒绝相对/不存在的 cwd：不产生登记、不调用 startActivation', async () => {
  const harness = createHarness()
  await assert.rejects(
    () => dispatch(harness, { task: '相对 cwd', label: '非法cwd相对', cwd: 'relative/dir' }),
    /cwd 必须是绝对路径/,
  )
  await assert.rejects(
    () => dispatch(harness, { task: '不存在 cwd', label: '非法cwd不存在', cwd: path.join(HOME, 'definitely-not-exist') }),
    /cwd 不存在/,
  )
  assert.equal(harness.activations.length, 0)
  assert.equal(subordinates.listSubordinates().some((entry) => entry.title === '非法cwd相对' || entry.title === '非法cwd不存在'), false)
})

test('supervisor_cleanup：只删除本主管超过保留期的已关闭记录，dry_run 不删除，并清理过期检查单', async () => {
  const harness = createHarness()
  const now = Date.now()
  const old = now - 10 * 24 * 60 * 60 * 1000
  const makeClosed = (sessionId, supervisor, closedAt) => {
    subordinates.registerSubordinate({ sessionId, supervisor, title: sessionId, task: 't' })
    subordinates.updateSubordinate(sessionId, { status: 'done', completedAt: closedAt, closedAt })
  }
  makeClosed('clean-old', 'sup-1', old)
  makeClosed('clean-new', 'sup-1', now)
  makeClosed('clean-other', 'sup-2', old)
  subordinates.registerSubordinate({ sessionId: 'clean-open', supervisor: 'sup-1', title: 'clean-open', task: 't' })
  store.saveSessionConfig({
    sessionId: 'sup-1',
    checks: [
      { id: 'chk-old', resolvedAt: old },
      { id: 'chk-new', resolvedAt: now },
      { id: 'chk-open', resolvedAt: 0 },
    ],
    checkLog: [
      { at: old, checkId: 'chk-old', action: 'issue' },
      { at: now, checkId: 'chk-new', action: 'reissue' },
    ],
  })

  const cleanup = harness.tools.get('supervisor_cleanup')
  assert.ok(cleanup, 'supervisor_cleanup 工具应已注册')
  const dry = await cleanup.execute({ older_than_days: 7, dry_run: true }, SUPERVISOR_EXEC)
  assert.equal(dry.removable, 1)
  assert.equal(dry.removed_count, 0)
  assert.ok(subordinates.loadSubordinateRaw('clean-old'))

  const result = await cleanup.execute({ older_than_days: 7 }, SUPERVISOR_EXEC)
  assert.equal(result.removed_count, 1)
  assert.deepEqual(result.removed, ['clean-old'])
  assert.equal(subordinates.loadSubordinateRaw('clean-old'), null)
  assert.ok(subordinates.loadSubordinateRaw('clean-new'))
  assert.ok(subordinates.loadSubordinateRaw('clean-other'))
  assert.ok(subordinates.loadSubordinateRaw('clean-open'))
  assert.equal(result.pruned_checks, 1)
  assert.equal(result.pruned_check_logs, 1)
  const cfg = store.loadSessionConfig('sup-1')
  assert.deepEqual(cfg.checks.map((check) => check.id), ['chk-new', 'chk-open'])
  assert.equal(cfg.checkLog.length, 1)
})

test('回收 TOCTOU：await 后代查询期间子代理重新进入 running，不误杀并改回收下一个', async () => {
  let firstId = ''
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 2) throw capacityError()
      return create(spec)
    },
    // 模拟 await 期间宿主把子代理从 idle 切回 running。
    listDescendants: async (childId) => {
      if (childId === firstId) {
        harness.agents.set(childId, { id: childId, status: 'running', inbox: { nextTurn: [], nextStep: [] } })
        await tick(5)
      }
      return []
    },
  })

  const first = await dispatch(harness, { task: '先空闲后运行', label: '先空闲后运行' })
  firstId = first.child_id
  const second = await dispatch(harness, { task: '保持空闲', label: '保持空闲' })
  for (const item of [first, second]) {
    harness.agents.set(item.child_id, { id: item.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  }

  const third = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(third.ok, true)
  assert.equal(harness.activations[0].disposed, false, 'await 期间恢复 running 的子代理不能被回收')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'starting')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).closedAt, 0)
  assert.equal(harness.activations[1].disposed, true, '跳过 running 后应继续回收下一个空闲子代理')
  assert.equal(subordinates.loadSubordinateRaw(second.child_id).status, 'evicted')

  harness.activations[2].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('回收 TOCTOU：await 后代查询期间收到 inbox 消息的空闲子代理不回收', async () => {
  let firstId = ''
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      return create(spec)
    },
    listDescendants: async (childId) => {
      if (childId === firstId) {
        harness.agents.set(childId, {
          id: childId,
          status: 'idle',
          inbox: { nextTurn: [{ id: 'late-msg' }], nextStep: [] },
        })
        await tick(5)
      }
      return []
    },
  })

  const first = await dispatch(harness, { task: '等待期间来消息', label: '等待期间来消息' })
  firstId = first.child_id
  harness.agents.set(first.child_id, { id: first.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })

  await assert.rejects(
    () => dispatch(harness, { task: '新任务', label: '新任务' }),
    (error) => error?.code === 'ACTIVATION_LIMIT_REACHED',
  )
  assert.equal(harness.activations[0].disposed, false, 'await 期间收到新消息的子代理不能被回收')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'starting')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).closedAt, 0)
})

test('回收 TOCTOU：await 期间激活结果已结算，记录保持 done 且不产出回收通知', async () => {
  let firstId = ''
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 2) throw capacityError()
      return create(spec)
    },
    listDescendants: async (childId) => {
      if (childId === firstId) {
        // 结算发生在 await 检查期间：finalize 立即写 done + 发回调，active 条目随之清空。
        harness.activations[0].resolve({ output: [{ type: 'text', text: '在等待期间完成' }], stopReason: 'completed' })
        await tick(5)
      }
      return []
    },
  })

  const first = await dispatch(harness, { task: '等待期间完成', label: '等待期间完成' })
  firstId = first.child_id
  const second = await dispatch(harness, { task: '保持空闲', label: '保持空闲' })
  for (const item of [first, second]) {
    harness.agents.set(item.child_id, { id: item.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  }

  const third = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(third.ok, true)
  assert.equal(callbacks(harness).length, 1, '结算回调优先，且只应有一条')
  assert.match(callbacks(harness)[0], /在等待期间完成/)
  assert.equal(harness.activations[0].disposed, false, '已结算的子代理不能被回收覆盖')
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'done')
  assert.ok(subordinates.loadSubordinateRaw(first.child_id).closedAt > 0)
  assert.equal(subordinates.loadSubordinateRaw(second.child_id).status, 'evicted')

  const evictionNotices = texts(harness).filter((text) => text.includes('<supervisor-eviction>'))
  assert.equal(evictionNotices.length, 1)
  assert.equal(evictionNotices[0].includes(first.child_id), false, '已结算子代理不应出现在回收通知中')
  assert.ok(evictionNotices[0].includes(second.child_id))

  harness.activations[2].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('回收保护：blocked / need-approval 的空闲子代理不被回收，只回收普通 idle', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 3) throw capacityError()
      return create(spec)
    },
  })

  const blocked = await dispatch(harness, { task: '等待授权', label: '等待授权' })
  const approval = await dispatch(harness, { task: '等待批准', label: '等待批准' })
  const idle = await dispatch(harness, { task: '普通空闲', label: '普通空闲' })
  for (const item of [blocked, approval, idle]) {
    harness.agents.set(item.child_id, { id: item.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  }
  const report = harness.tools.get('supervisor_report')
  await report.execute({ outcome: 'blocked', summary: '等待人工授权' }, makeExec(blocked.child_id))
  await report.execute({ outcome: 'need-approval', summary: '等待审批' }, makeExec(approval.child_id))

  const fourth = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(fourth.ok, true)
  assert.equal(harness.activations[0].disposed, false, 'blocked 子代理不能被回收')
  assert.equal(harness.activations[1].disposed, false, 'need-approval 子代理不能被回收')
  assert.equal(harness.activations[2].disposed, true, '普通 idle 子代理应被回收')
  assert.equal(subordinates.loadSubordinateRaw(blocked.child_id).status, 'blocked')
  assert.equal(subordinates.loadSubordinateRaw(blocked.child_id).closedAt, 0)
  assert.equal(subordinates.loadSubordinateRaw(approval.child_id).status, 'need-approval')
  assert.equal(subordinates.loadSubordinateRaw(idle.child_id).status, 'evicted')

  harness.activations[3].resolve({ output: [], stopReason: 'completed' })
  await tick()
})

test('eviction-failed 记录：迟到 done 不算第二条回调，取消接口返回已是 failed', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      const activation = create(spec)
      if (index === 0) {
        activation.dispose = async () => {
          activation.disposed = true
          throw new Error('dispose boom')
        }
      }
      return activation
    },
  })

  const first = await dispatch(harness, { task: '回收失败', label: '回收失败' })
  harness.agents.set(first.child_id, { id: first.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  await assert.rejects(
    () => dispatch(harness, { task: '新任务', label: '新任务' }),
    (error) => error?.code === 'ACTIVATION_LIMIT_REACHED',
  )
  assert.equal(
    callbacks(harness).filter((text) => text.includes('eviction-failed')).length,
    1,
    '回收失败本身应恰好一条终态说明回调',
  )
  assert.match(callbacks(harness).join('\n'), /eviction-failed/)

  const reported = await harness.tools.get('supervisor_report').execute(
    { outcome: 'done', summary: '迟到的完成' },
    makeExec(first.child_id),
  )
  assert.equal(reported.ignored, true)
  assert.equal(reported.evictionFailed, true)
  assert.equal(
    callbacks(harness).filter((text) => text.includes(first.child_id)).length,
    1,
    'eviction-failed 已占用终态名额，迟到 done 不得重复回调',
  )
  assert.equal(subordinates.loadSubordinateRaw(first.child_id).status, 'failed')

  const canceled = await harness.tools.get('supervisor_cancel').execute({ child_id: first.child_id }, SUPERVISOR_EXEC)
  assert.equal(canceled.alreadyEvicted, true)
  assert.equal(canceled.status, 'failed')
  assert.equal(canceled.evictionFailed, true)

  const beforeLate = callbacks(harness).length
  harness.activations[0].resolve({ output: [{ type: 'text', text: '迟到的结果' }], stopReason: 'completed' })
  await tick(80)
  assert.equal(callbacks(harness).length, beforeLate, '回收失败后迟到的 activation.result 不能再产生回调')
})

test('终态汇报（done）之后迟到的 running 进度不覆盖终态、不重复回调', async () => {
  const harness = createHarness()
  const dispatched = await dispatch(harness)
  const childExec = makeExec(dispatched.child_id)
  const report = harness.tools.get('supervisor_report')

  await report.execute({ outcome: 'done', summary: '已交付' }, childExec)
  assert.equal(callbacks(harness).length, 1)

  const late = await report.execute({ outcome: 'running', summary: '迟到进度' }, childExec)
  assert.equal(late.duplicate, true)
  const raw = subordinates.loadSubordinateRaw(dispatched.child_id)
  assert.equal(raw.status, 'done')
  assert.equal(raw.resultSummary, '已交付')
  assert.equal(callbacks(harness).length, 1)

  harness.activations[0].resolve({ output: [{ type: 'text', text: '重复结果' }], stopReason: 'completed' })
  await tick(80)
  assert.equal(callbacks(harness).length, 1)
})

test('回收可观测性：主管收到 supervisor-eviction 通知，记录暴露回收时间，默认列表保持未关闭语义', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      return create(spec)
    },
  })

  const first = await dispatch(harness, { task: '腾槽任务', label: '腾槽任务' })
  harness.agents.set(first.child_id, { id: first.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  const second = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(second.ok, true)

  const notices = texts(harness).filter((text) => text.includes('<supervisor-eviction>'))
  assert.equal(notices.length, 1, '回收必须给主管一条独立通知')
  assert.ok(notices[0].includes(first.child_id))
  assert.ok(notices[0].includes('容量回收'))
  assert.equal(callbacks(harness).length, 0, '回收通知不得冒充完成回调')

  const raw = subordinates.loadSubordinateRaw(first.child_id)
  assert.ok(raw.evictionNoticeAt > 0)
  assert.equal(raw.callbackPending, false)
  assert.ok(raw.closedAt > 0)

  const single = await harness.tools.get('supervisor_status').execute({ child_id: first.child_id }, SUPERVISOR_EXEC)
  assert.equal(single.evicted, true)
  assert.equal(single.evictionNoticeAt, raw.evictionNoticeAt)
  assert.equal(single.closed, true)

  const listed = await harness.tools.get('supervisor_status').execute({}, SUPERVISOR_EXEC)
  assert.equal(
    listed.tasks.some((item) => item.child_id === first.child_id),
    false,
    '默认列表只列未关闭任务，evicted 记录通过 include_closed 查看',
  )
  assert.equal(
    subordinates.pendingFor('sup-1').some((item) => item.subordinate === first.child_id),
    false,
    '回收通知已送达时不应留在待处理列表',
  )

  harness.activations[1].resolve({ output: [], stopReason: 'completed' })
  await waitFor(() => callbacks(harness).length === 1)
})

test('回收通知投递失败：记录已关闭，不再由待处理列表兜底追查', async () => {
  const harness = createHarness({
    startActivationImpl: async ({ index, spec, makeActivation: create }) => {
      if (index === 1) throw capacityError()
      return create(spec)
    },
  })

  const first = await dispatch(harness, { task: '通知失败任务', label: '通知失败任务' })
  harness.agents.set(first.child_id, { id: first.child_id, status: 'idle', inbox: { nextTurn: [], nextStep: [] } })
  // 模拟主管会话暂不可用：回收通知无法送达。
  harness.agents.delete('sup-1')
  const second = await dispatch(harness, { task: '新任务', label: '新任务' })
  assert.equal(second.ok, true)

  const raw = subordinates.loadSubordinateRaw(first.child_id)
  assert.equal(raw.status, 'evicted')
  assert.equal(raw.callbackPending, false)
  assert.equal(raw.callbackFailed, true)
  assert.equal(raw.callbackAttempts, 3)
  assert.equal(Boolean(raw.evictionNoticeAt), false)
  assert.ok(raw.closedAt > 0)
  assert.equal(
    subordinates.pendingFor('sup-1').some((item) => item.subordinate === first.child_id),
    false,
    '已关闭记录不再算待办（回收通知未送达也不让历史记录堆进 pending）',
  )

  harness.agents.set('sup-1', harness.supervisor)
  harness.activations[1].resolve({ output: [], stopReason: 'completed' })
  await tick()
})
