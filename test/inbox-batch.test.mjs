// 回调合并收件箱专项测试：假 deliverToAgent + 假定时器/假事件，完全确定性。
// 语义（与 src/inbox.mjs 一致）：
//   - 主管空闲（agent 不存在或 status !== 'running'）且无待投递队列 → 立刻直投，不等合并窗口、不合并。
//   - 主管忙碌（status === 'running'）→ 挂起；变为空闲时把积压合并成一次投递；窗口到期为兜底。
import test from 'node:test'
import assert from 'node:assert/strict'
import { inbox } from '../src/inbox.mjs'

function harness({ deliver, wait = 1500, status = 'idle', agentMissing = false, events = true } = {}) {
  const calls = []
  const timers = []
  const polls = []
  const listeners = []
  const agent = { status, followup: () => true }
  const ctx = {
    agents: { get: () => (agentMissing ? null : agent) },
    on: events
      ? (event, handler) => { listeners.push({ event, handler }) }
      : undefined,
    off: events
      ? (event, handler) => {
          const i = listeners.findIndex(l => l.event === event && l.handler === handler)
          if (i >= 0) listeners.splice(i, 1)
        }
      : undefined,
    effect: fn => { ctx._dispose = fn(); return ctx._dispose },
  }
  const deps = {
    deliverToAgent: (c, supervisor, text, quiet) => {
      calls.push({ supervisor, text, quiet })
      return deliver ? deliver(c, supervisor, text, quiet) : true
    },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t },
    clearTimeout: t => { if (t) t.cleared = true },
    setInterval: (fn, ms) => { const p = { fn, ms, cleared: false }; polls.push(p); return p },
    clearInterval: p => { if (p) p.cleared = true },
  }
  const enqueue = inbox(ctx, wait, deps)
  // 推进合并窗口兜底定时器。
  const fire = () => { const t = timers.filter(x => !x.cleared).pop(); assert.ok(t, '应有待触发的窗口定时器'); t.cleared = true; t.fn() }
  // 主管变为空闲：翻转 status 后触发实现已注册的唤醒源（事件退订前先发一次，轮询再补一次）。
  const goIdle = () => {
    agent.status = 'idle'
    for (const l of [...listeners]) l.handler()
    for (const p of polls.filter(x => !x.cleared)) p.fn()
  }
  // 记录每条回执的结算次数与取值，用于断言「恰好结算一次」。
  const track = (p, bag) => { p.then(v => bag.push(v), () => bag.push('rejected')); return p }
  return { enqueue, calls, timers, polls, listeners, fire, goIdle, track, agent, ctx }
}

test('忙碌时窗口内 N 条合并为一次投递，顺序为入队顺序（空闲信号触发）', async () => {
  const h = harness({ status: 'running' })
  const bag = []
  const ps = ['c1', 'c2', 'c3'].map(id => h.track(h.enqueue('sup', id, 'done', `全文-${id}`, { resultSummary: `摘要-${id}` }), bag))
  assert.equal(h.calls.length, 0, '主管忙碌且窗口未到不应投递')
  h.goIdle()
  const results = await Promise.all(ps)
  assert.equal(h.calls.length, 1, '只投递一次')
  assert.equal(h.calls[0].quiet, true)
  const text = h.calls[0].text
  const idx = ['c1', 'c2', 'c3'].map(id => text.indexOf(`下属会话：${id}`))
  assert.ok(idx.every(i => i >= 0), '三条都应出现在合并文本里')
  assert.deepEqual([...idx].sort((a, b) => a - b), idx, '顺序应等于入队顺序')
  assert.deepEqual(results, [true, true, true])
  assert.equal(bag.length, 3, '三条各结算一次')
  // 唤醒源应已全部释放，再次触发不得重复投递。
  assert.equal(h.timers.filter(t => !t.cleared).length, 0, '窗口定时器应已清')
  assert.equal(h.listeners.length, 0, '事件应已退订')
  assert.equal(h.polls.filter(p => !p.cleared).length, 0, '轮询应已清')
  h.goIdle()
  assert.equal(h.calls.length, 1, '不得重复投递')
})

test('单条 flush 投全文不截断（忙碌→空闲）', async () => {
  const h = harness({ status: 'running' })
  const long = 'x'.repeat(5000)
  const bag = []
  const p = h.track(h.enqueue('sup', 'c1', 'done', long, { resultSummary: long }), bag)
  assert.equal(h.calls.length, 0, '忙碌期间不应直投')
  h.goIdle()
  assert.equal((await p), true)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].text, long)
  assert.equal(bag.length, 1, '恰好结算一次')
})

test('wait=0 直投，不进窗口', async () => {
  const h = harness({ wait: 0 })
  const ok = await h.enqueue('sup', 'c1', 'done', '全文', {})
  assert.equal(ok, true)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].text, '全文')
  assert.equal(h.timers.length, 0, '不应建立窗口定时器')
})

test('同 childId 窗口内只保留最新文本，两次投递都 resolve（忙碌→空闲）', async () => {
  const h = harness({ status: 'running' })
  const bag = []
  const p1 = h.track(h.enqueue('sup', 'c1', 'running', '旧文本', { resultSummary: '旧摘要' }), bag)
  const p2 = h.track(h.enqueue('sup', 'c1', 'done', '新文本', { resultSummary: '新摘要' }), bag)
  h.goIdle()
  assert.deepEqual(await Promise.all([p1, p2]), [true, true])
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].text, '新文本', '单条应投最新全文')
  assert.equal(bag.length, 2, '两条各结算一次')
})

test('flush 同步抛错：每一条都有明确失败出口，不静默丢失（忙碌→空闲）', async () => {
  const h = harness({ status: 'running', deliver: () => { throw new Error('boom') } })
  const bag = []
  const ps = ['c1', 'c2'].map(id => h.track(h.enqueue('sup', id, 'done', `t-${id}`, {}), bag))
  h.goIdle()
  assert.deepEqual(await Promise.all(ps), [false, false])
  assert.equal(h.calls.length, 1)
  assert.equal(bag.length, 2, '两条各结算一次')
})

test('flush 异步 reject：每一条都有明确失败出口（忙碌→空闲）', async () => {
  const h = harness({ status: 'running', deliver: () => Promise.reject(new Error('async boom')) })
  const bag = []
  const ps = ['c1', 'c2'].map(id => h.track(h.enqueue('sup', id, 'done', `t-${id}`, {}), bag))
  h.goIdle()
  assert.deepEqual(await Promise.all(ps), [false, false])
  assert.equal(bag.length, 2, '两条各结算一次')
})

test('紧急态（blocked/stalled/need-approval）立即直投，不进合并窗口', async () => {
  for (const status of ['blocked', 'stalled', 'need-approval']) {
    for (const supStatus of ['idle', 'running']) {
      const h = harness({ status: supStatus })
      const ok = await h.enqueue('sup', 'c1', status, `紧急-${status}`, {})
      assert.equal(ok, true)
      assert.equal(h.calls.length, 1)
      assert.equal(h.calls[0].text, `紧急-${status}`)
      assert.equal(h.calls[0].quiet, undefined, '紧急态走非 quiet 直投')
      assert.equal(h.timers.length, 0)
    }
  }
})

test('满 6 条立即 flush，无需等窗口（忙碌）', async () => {
  const h = harness({ status: 'running' })
  const bag = []
  const ps = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(id => h.track(h.enqueue('sup', id, 'done', `t-${id}`, {}), bag))
  assert.deepEqual(await Promise.all(ps), [true, true, true, true, true, true])
  assert.equal(h.calls.length, 1)
  assert.equal(bag.length, 6, '六条各结算一次')
})

// ── 新增：空闲直投 ────────────────────────────────────────────────

test('主管空闲：单条回执立刻直投，不建窗口定时器、不合并', async () => {
  const h = harness({ status: 'idle' })
  const bag = []
  const p = h.track(h.enqueue('sup', 'c1', 'done', '全文-c1', { resultSummary: '摘要-c1' }), bag)
  assert.equal(h.calls.length, 1, '不等待合并窗口即已投递')
  assert.equal(h.timers.length, 0, '不应建立窗口定时器')
  assert.equal(h.polls.length, 0, '不应建立轮询')
  assert.equal(h.listeners.length, 0, '不应订阅空闲事件')
  assert.equal(h.calls[0].text, '全文-c1')
  assert.equal(h.calls[0].quiet, true)
  assert.equal(await p, true)
  assert.equal(bag.length, 1, '恰好结算一次')
})

test('主管空闲：连续两条各自独立投递，不合并，每条恰好结算一次', async () => {
  const h = harness({ status: 'idle' })
  const bag = []
  const p1 = h.track(h.enqueue('sup', 'c1', 'done', '全文-c1', { resultSummary: '摘要-c1' }), bag)
  const p2 = h.track(h.enqueue('sup', 'c2', 'done', '全文-c2', { resultSummary: '摘要-c2' }), bag)
  assert.deepEqual(await Promise.all([p1, p2]), [true, true])
  assert.equal(h.calls.length, 2, '两条各自投递，不合并')
  assert.deepEqual(h.calls.map(c => c.text), ['全文-c1', '全文-c2'])
  assert.ok(h.calls.every(c => !c.text.includes('下属会话：')), '不应出现合并文本')
  assert.equal(h.timers.length, 0)
  assert.equal(bag.length, 2, '两条各结算一次')
})

test('取不到主管 agent（agents.get 返回 null）视为空闲：立刻直投', async () => {
  const h = harness({ agentMissing: true })
  const ok = await h.enqueue('sup', 'c1', 'done', '全文', {})
  assert.equal(ok, true)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].text, '全文')
  assert.equal(h.timers.length, 0)
})

test('忙碌期间挂起：窗口到期兜底触发仍合并投递（空闲信号始终未到）', async () => {
  const h = harness({ status: 'running' })
  const bag = []
  const ps = ['c1', 'c2'].map(id => h.track(h.enqueue('sup', id, 'done', `全文-${id}`, { resultSummary: `摘要-${id}` }), bag))
  assert.equal(h.calls.length, 0, '忙碌期间不应投递')
  h.fire()
  assert.deepEqual(await Promise.all(ps), [true, true])
  assert.equal(h.calls.length, 1, '兜底路径仍只投递一次')
  const text = h.calls[0].text
  assert.ok(text.includes('下属会话：c1') && text.includes('下属会话：c2'), '两条都应出现在合并文本里')
  assert.equal(bag.length, 2, '两条各结算一次')
  // 兜底投递后窗口定时器应已清；再触发空闲信号不得重复投递。
  h.goIdle()
  assert.equal(h.calls.length, 1, '不得重复投递')
})

test('忙碌且无事件通道：降级为 50ms 轮询，变空闲后合并投递', async () => {
  const h = harness({ status: 'running', events: false })
  const bag = []
  const ps = ['c1', 'c2'].map(id => h.track(h.enqueue('sup', id, 'done', `全文-${id}`, {}), bag))
  assert.equal(h.calls.length, 0)
  assert.equal(h.polls.length, 1, '应降级到轮询')
  assert.equal(h.polls[0].ms, 50)
  h.goIdle()
  assert.deepEqual(await Promise.all(ps), [true, true])
  assert.equal(h.calls.length, 1)
  assert.equal(bag.length, 2)
  assert.equal(h.polls.filter(p => !p.cleared).length, 0, '轮询应已清')
})
