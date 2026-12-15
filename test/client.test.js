import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// Test private logic in the shipped factory without adding production exports.
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const EXPORTS = 'name: PLUGIN_ID, enqueue, summarize, readReceipt, resolveSessionId, computeLayerPosition, LAYER_CSS,'
  + ' collectReceipts, detectSupervisorSession, parseReceipt, groupReceipts, panelSummary, receiptKey, normStatus, formatTime,'
  + ' readHostNotice, collectHostNotices, markSupervisor, supervisorSessions, STOP_STATUS, HOST_NOTICE_KINDS,'
  + ' parseReceipts, receiptKindFromTag, watchdogStatus, CHECK_STATUS, REMINDER_STATUS,'
  + ' ENTER_MS, FADE_START_MS, HOLD_MS, EXIT_MS, TOAST_TTL_MS, ANIM_PREFIX, routeTemplate,'
let api
vm.runInNewContext(source.replace('name: PLUGIN_ID,', EXPORTS), {
  window: { __ModuleLoader__: { load(m) { api = m.factory(() => ({})) } } },
})

function modeTransport(result, state, ok=true) {
  const calls=[],sent=[]
  const request=vm.runInNewContext(`(function(){${source.slice(source.indexOf('function unwrapReply('),source.indexOf('function Editor('))};return request})()`,{
    scope:{remote:{commands:{execute:async(sessionId,command)=>{sent.push(command);return {ok:true,value:{result}}}}}},t:key=>key,
    fetch:async url=>{calls.push(url);return {ok,status:ok?200:503,json:async()=>({ok,state})}}
  })
  return {request,calls,sent}
}
const live={models:[{provider:'magpie',model:'auto/deepseek-v4.1-flash'}],enabled:true,registered:true,config:{mode:'balanced'}}
for(const action of ['save','enable','disable']) test(`mode ${action} summary reloads current session`,async()=>{
  const state={...live,enabled:action!=='disable'}
  const {request,calls}=modeTransport({kind:'success',text:'主管配置已保存'},state)
  assert.equal(await request('session-a',action),state)
  assert.deepEqual(calls,['/supervisor-mode/state?session=session-a'])
})
test('mode summary cannot fabricate empty state on read failure',async()=>{
  await assert.rejects(modeTransport({kind:'success',text:'saved'},null,false).request('s','save'),/503/)
})
test('mode complete reply is read back once through the read-only route',async()=>{
  // 面板成功回执只带一句摘要，result.data 不再被采信；状态必须且只能从只读路由回读一次。
  const state={...live,enabled:false}
  const {request,calls,sent}=modeTransport({kind:'success',text:'主管配置已保存',data:live},state)
  assert.equal(await request('s','save'),state)
  assert.deepEqual(calls,['/supervisor-mode/state?session=s'])
  assert.equal(sent.length,1)
})
test('mode write applied with unavailable readback says so and never resends the command',async()=>{
  const {request,calls,sent}=modeTransport({kind:'success',text:'主管配置已保存',data:live},undefined)
  await assert.rejects(request('s','save'),e=>{
    assert.equal(e.issues[0].stage,'save.readback')
    assert.equal(e.issues[0].code,'WRITE_APPLIED_READBACK_UNAVAILABLE')
    assert.equal(e.writeApplied,true)
    assert.match(e.message,/readbackUnavailable/)
    return true
  })
  assert.deepEqual(calls,['/supervisor-mode/state?session=s'])
  assert.equal(sent.length,1)
})
const row = (id, status = 'done') => ({ id, status, text: String(id) })
const four = [1, 2, 3, 4].map(id => row(id))

/* ------------------------------------------------------------------ */
/* 纯逻辑：队列 / 摘要 / 解析 / 分组 / 定位                              */
/* ------------------------------------------------------------------ */

test('第五条跨批到达，含1500ms边界，连续合并保留原文', () => {
  const q = api.enqueue([], four, 0)
  assert.equal(q.length, 4)
  assert.equal(api.enqueue(q, [row(5)], 1501).length, 5)
  const merged = api.enqueue(q, [row(5)], 1500)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].receipts.length, 5)
  assert.equal(api.enqueue(merged, [row(6)], 1510)[0].receipts.map(r => r.text).join(','), '1,2,3,4,5,6')
})
test('慢流上限6，饱和后仍能合并', () => {
  let q = []
  for (let i = 0; i < 12; i++) q = api.enqueue(q, [row(i)], i * 1600)
  assert.equal(q.length, 6)
  assert.equal(q[0].id, 6)
  q = api.enqueue(q, four, 17601)
  assert.equal(q.at(-1).receipts.length, 5)
})
test('仅终态弹出，running 在过滤前登记已见', () => {
  for (const status of ['done', 'failed', 'blocked', 'need-approval', 'aborted', 'running', 'unknown']) {
    assert.equal(api.enqueue([], [row(1, status)], 0).length, ['running', 'unknown'].includes(status) ? 0 : 1)
  }
  // 所有 fresh 回执（含 running）先登记 seen，再做终态过滤弹 toast。
  assert.ok(source.indexOf('for (const receipt of fresh) seen.add(receiptKey(receipt))') < source.indexOf('const popping = fresh.filter'))
})
test('双判据、两行摘要及原文保真', () => {
  const text = '下属会话：a\n状态：done / ok\n任务：A\n结果摘要：B\ndetails：C\n建议动作：D'
  function read(content, source) { return api.readReceipt({ type: 'user/message', data: { content, source } }) }
  assert.equal(read(text), null)
  assert.equal(read([{ text }], { kind: 'supervisor-callback' }).text, text)
  assert.equal(read('<supervisor-callback>\n' + text).status, 'done')
  assert.equal(api.summarize(text), '任务：A\n结果摘要：B')
  assert.equal(api.summarize('x'.repeat(500)).length, 161)
})
test('事件启发式与 supervisor-panel 同源：≥1 条回执 → true，空 → null', () => {
  const raw = '<supervisor-callback>\n下属会话：child-1（worker）\n状态：done\n任务：A\n## 结果摘要\nB\n## details\nA独有细节\n## 建议动作\n复查\n</supervisor-callback>'
  const eviction = '<supervisor-eviction>\n下属会话：child-2\n原因：容量回收\n## 说明\n已回收。\n</supervisor-eviction>'
  const ev = (seq, text, kind) => ({ type: 'event', event: { type: 'user/message', seq, time: 1700000000000 + seq, data: { id: 'm' + seq, content: [{ type: 'text', text }], ...(kind ? { source: { kind } } : {}) } } })
  const receipts = api.collectReceipts([ev(1, '普通提问', 'user'), ev(2, raw, 'supervisor-callback'), ev(3, eviction)])
  assert.equal(receipts.length, 2)
  assert.equal(api.detectSupervisorSession(receipts), true)
  assert.equal(api.detectSupervisorSession([]), null)
  assert.equal(receipts[0].details, 'A独有细节')
  assert.equal(receipts[0].action, '复查')
  assert.equal(receipts[0].childId, 'child-1')
  assert.equal(receipts[0].name, 'worker')
  assert.equal(receipts[1].kind, 'eviction')
  // 错标 sessionId 的事件拒收（按会话隔离）。
  assert.equal(api.collectReceipts([{ ...ev(2, raw, 'supervisor-callback'), sessionId: 'B' }], 'A').length, 0)
  assert.equal(api.normStatus('done / stopReason'), 'done')
  assert.equal(api.normStatus(''), '')
})
test('来源分组：按 childId 分卡，未知来源单独成组，组间按最新一条从新到旧，组内最新在前', () => {
  const mk = (seq, childId, name = '') => ({ seq, tag: 'supervisor-callback', childId, name, kind: 'callback', status: 'done', summary: 's' + seq, raw: 'r' + seq, time: 0 })
  const groups = api.groupReceipts([mk(1, 'a', 'worker'), mk(2, 'b'), mk(3, 'a'), mk(4, '')])
  // 未知来源 seq=4 最新 → 置顶；a 组最新 3 → 次之；b 组最新 2 → 最后。
  assert.deepEqual(Array.from(groups.map(g => g.source)), ['（未知来源）', 'a', 'b'])
  const groupA = groups.find(g => g.source === 'a')
  assert.equal(groupA.name, 'worker')
  assert.deepEqual(Array.from(groupA.items.map(r => r.seq)), [3, 1])
  assert.deepEqual(Array.from(groups.find(g => g.source === 'b').items.map(r => r.seq)), [2])
})
test('收拢摘要截断上限 200 不提高，展开 details 不截断', () => {
  const long = '字'.repeat(7000)
  const receipt = { summary: long, raw: long, details: long, action: '复查' }
  assert.equal(api.panelSummary(receipt).length, 200)
  assert.equal(api.panelSummary({ summary: '', raw: 'x'.repeat(500) }).length, 200)
  assert.match(api.LAYER_CSS, /-webkit-line-clamp: 4/)
})
test('会话切换键与窄屏定位', () => {
  assert.notEqual(api.resolveSessionId({ sessionId: 'A' }), api.resolveSessionId({ envelopeSessionId: 'B' }))
  assert.match(source, /h\(SessionEnvelope, \{ key: sessionId, sessionId \}/)
  assert.deepEqual({ ...api.computeLayerPosition({ left: 500, bottom: 40 }, 1280, 800) }, { top: 48, left: 500 })
  assert.deepEqual({ ...api.computeLayerPosition({ left: 1200, bottom: 40 }, 1280, 800) }, { top: 48, left: 884 })
  assert.deepEqual({ ...api.computeLayerPosition({ left: 300, bottom: 40 }, 320, 600) }, { top: 48, left: 16 })
})
test('3 秒淡出契约：合法 keyframes 名、不 hover 暂停、animationend 与兜底 timer', () => {
  // 0.2.0 实测根因：动画名里带 @ 与 /，@keyframes 整条被 CSS 解析器丢弃 →
  // 动画不跑、animationend 永不触发，toast 只能等队列溢出才消失。
  assert.equal(api.FADE_START_MS, 3000)
  assert.equal(api.HOLD_MS, api.FADE_START_MS - api.ENTER_MS)
  assert.equal(api.TOAST_TTL_MS, api.ENTER_MS + api.HOLD_MS + api.EXIT_MS + 200)
  assert.equal(api.ANIM_PREFIX, 'dsh-supervisor-envelope')
  assert.match(api.LAYER_CSS, /@keyframes dsh-supervisor-envelope-in/)
  assert.match(api.LAYER_CSS, /@keyframes dsh-supervisor-envelope-out/)
  assert.doesNotMatch(api.LAYER_CSS, /@keyframes @/)
  assert.match(api.LAYER_CSS, /toast\] \{[^}]*180ms[^}]*240ms ease-in 3000ms[^}]*animation-play-state: running/)
  assert.doesNotMatch(api.LAYER_CSS, /toast\]:hover[^{}]*\{ animation-play-state: paused/)
  assert.match(source, /event\.animationName === ANIM_PREFIX \+ '-out'\) onDone/)
  assert.match(source, /TOAST_TTL_MS/)
  assert.match(source, /clearTimeout\(timer\)/)
})
test('兜底 timer 按到达时间设 3440ms 上限；到期强制移除，动画结束也移除，卸载清理', () => {
  const { mount, add, timers } = harness()
  const feed = add('S', [userEvent(1, RICH, 'supervisor-callback')])
  const inst = mount({ sessionId: 'S' })
  inst.render() // 挂载：历史回执登记已见，不弹也不 arm timer
  assert.equal(timers.filter(t => !t.cleared).length, 0)
  feed.set([userEvent(1, RICH, 'supervisor-callback'), userEvent(2, CALLBACK('child-1（worker）', 'done', '新完成。'), 'supervisor-callback')])
  inst.render() // 效应内 setState
  let layer = deep(inst.render().children[1])
  let toasts = findAll(layer, n => 'data-supervisor-envelope-toast' in n.props)
  assert.equal(toasts.length, 1)
  const armed = timers.filter(t => !t.cleared)
  assert.equal(armed.length, 1)
  assert.ok(armed[0].ms > 3300 && armed[0].ms <= 3440, 'ttl=' + armed[0].ms)
  // 1) 兜底到期：强制 dropToast，下一次渲染不再有 toast。
  armed[0].fn()
  layer = deep(inst.render().children[1])
  assert.equal(findAll(layer, n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  // 2) 新 toast 的 animationend 仍然立即移除（不依赖 timer 到期）。
  feed.set([
    userEvent(1, RICH, 'supervisor-callback'),
    userEvent(2, CALLBACK('child-1（worker）', 'done', '新完成。'), 'supervisor-callback'),
    userEvent(3, CALLBACK('child-1（worker）', 'failed', '再一条。'), 'supervisor-callback'),
  ])
  inst.render()
  layer = deep(inst.render().children[1])
  const [toast] = findAll(layer, n => 'data-supervisor-envelope-toast' in n.props)
  assert.ok(toast)
  toast.props.onAnimationEnd({ target: toast.props, currentTarget: toast.props, animationName: 'dsh-supervisor-envelope-out' })
  layer = deep(inst.render().children[1])
  assert.equal(findAll(layer, n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  // 2b) 双重移除路径：同一 id 再触发一次 dropToast（animationend 与兜底 timer 竞争）不得报错。
  toast.props.onAnimationEnd({ target: toast.props, currentTarget: toast.props, animationName: 'dsh-supervisor-envelope-out' })
  layer = deep(inst.render().children[1])
  assert.equal(findAll(layer, n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  // 3) 卸载清理：所有未触发的 timer 都被 clearTimeout。
  feed.set([
    userEvent(1, RICH, 'supervisor-callback'),
    userEvent(2, CALLBACK('child-1（worker）', 'done', '新完成。'), 'supervisor-callback'),
    userEvent(3, CALLBACK('child-1（worker）', 'failed', '再一条。'), 'supervisor-callback'),
    userEvent(4, CALLBACK('child-1（worker）', 'done', '第三条。'), 'supervisor-callback'),
  ])
  inst.render()
  inst.render()
  assert.ok(timers.some(t => !t.cleared))
  inst.unmount()
  assert.equal(timers.filter(t => !t.cleared).length, 0)
})
test('标题栏入口位于按钮左侧，body Portal 浮层跟随入口且窄屏防裁切', () => {
  assert.match(source, /order: -10/)
  assert.match(source, /const badge =[\s\S]*?ref: anchorRef/)
  assert.match(source, /return h\(React\.Fragment, null,\s*badge,\s*ReactDOM\.createPortal/)
})
test('chat 排他定义产出分割线节点，portal 样式匹配，容器 pointer-events 分层', () => {
  assert.match(source, /target: 'chat',[\s\S]*?exclusive: true[\s\S]*?kind: DIVIDER_KIND/)
  assert.match(source, /visibility: 'visible'/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-layer\] \{[^}]*position: fixed[^}]*pointer-events: none/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-panel\] \{[^}]*pointer-events: auto/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-panel\] \{[^}]*max-width: calc\(100vw - 32px\)/)
  assert.match(source, /ReactDOM.createPortal\([\s\S]*document.body/)
})

/* ------------------------------------------------------------------ */
/* 组件 harness：stub React hooks + sessions binding，真实执行组件      */
/* ------------------------------------------------------------------ */

const CALLBACK = (child, status, summary, extra = '') => [
  '<supervisor-callback>',
  '下属会话：' + child,
  '状态：' + status,
  '任务：任务' + child,
  '## 结果摘要',
  summary,
  extra,
  '</supervisor-callback>',
].filter(x => x !== '').join('\n')
const RICH = CALLBACK('child-1（worker）', 'done', '入口已注册。', '## details\nA独有细节\n## 建议动作\n复查')
const EVICTION = '<supervisor-eviction>\n下属会话：child-2\n原因：容量回收\n## 说明\n已回收。\n</supervisor-eviction>'
const userEvent = (seq, text, kind) => ({
  type: 'event',
  event: { type: 'user/message', seq, time: 1700000000000 + seq, data: { id: 'm' + seq, content: [{ type: 'text', text }], ...(kind ? { source: { kind } } : {}) } },
})

function harness() {
  let registered, factory, dividerRenderer
  const document = {
    body: {},
    head: { appendChild() {}, querySelector: () => null },
    querySelector: () => null,
    // lib/client.js dropLegacyStyles 用 querySelectorAll 清理旧 <style>；桩缺这个方法会让整个 apply 抛错。
    querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, remove() {} }),
  }
  let current = null, index = 0
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) { const o = current, i = index++; if (!(i in o.hooks)) o.hooks[i] = typeof init === 'function' ? init() : init; return [o.hooks[i], v => { o.hooks[i] = typeof v === 'function' ? v(o.hooks[i]) : v }] },
    useReducer(fn, init) { const o = current, i = index++; if (!(i in o.hooks)) o.hooks[i] = init; return [o.hooks[i], () => { o.hooks[i] = fn(o.hooks[i]); o.updates++ }] },
    useRef(init) { const o = current, i = index++; if (!(i in o.hooks)) o.hooks[i] = { current: init }; return o.hooks[i] },
    useMemo(fn, deps) { const o = current, i = index++; const p = o.hooks[i]; if (!p || !same(p.deps, deps)) o.hooks[i] = { deps, value: fn() }; return o.hooks[i].value },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) { const o = current, i = index++; const p = o.hooks[i]; if (!p || !same(p.deps, deps)) { if (p && p.cleanup) p.cleanup(); o.hooks[i] = { deps, cleanup: fn() } } },
  }
  const window = { __ModuleLoader__: { load(m) { factory = m.factory } }, addEventListener() {}, removeEventListener() {} }
  // 假 timer：组件里的兜底移除只在测试断言里触发，避免真实 3.4s 计时器拖住测试进程。
  const timers = []
  const setTimeoutFake = (fn, ms) => {
    const timer = { fn, ms, cleared: false }
    timers.push(timer)
    return timer
  }
  const clearTimeoutFake = timer => { if (timer) timer.cleared = true }
  new Function('window', 'document', 'console', 'setTimeout', 'clearTimeout', source)(window, document, console, setTimeoutFake, clearTimeoutFake)
  const plugin = factory(spec => ({
    react: React,
    'react-dom': { createPortal(node, target) { assert.equal(target, document.body); return node } },
  })[spec])
  const feeds = new Map()
  function add(sessionId, entries) {
    const listeners = new Set()
    let snapshot = { entries }
    const binding = {
      sessionId, listeners,
      eventSource: { getSnapshot: () => snapshot, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) } },
      set(next) { entries = next; snapshot = { entries }; for (const listener of listeners) listener() },
    }
    feeds.set(sessionId, binding)
    return binding
  }
  const chatDefs = []
  // sessions.list 快照：senderIsSubagent 的归属判据来源（真实宿主 service.ts:36 origin 字段、
  // service.ts:61-70 phase/byId；subagentAddress service.ts:356-358）。
  const summaries = { 'child-9': { origin: 'subagent' } }
  const listState = { byId: summaries, phase: 'pending', ids: Object.keys(summaries) }
  const subagentAddresses = new Set()
  plugin.apply({
    sessions: {
      binding: id => feeds.get(id),
      list: { getSnapshot: () => listState },
      subagentAddress: id => (subagentAddresses.has(id) ? { parentSessionId: 'SUP' } : undefined),
    },
    uiConversation: { events: { register(def) { chatDefs.push(def); return () => {} } } },
    slots: {
      inject(key, fn) {
        assert.ok(key === 'conversation.session.header.utilities' || key === 'conversation.chat.node')
        fn()
      },
      register(options, component) {
        if (options.name === 'conversation.chat.node') {
          assert.equal(options.key, 'supervisor-receipt-divider')
          dividerRenderer = component
          return () => {}
        }
        assert.equal(options.id, 'supervisor-envelope'); registered = { options, component }
      },
    },
  })
  function unmount(owner) {
    for (const key of Object.keys(owner.hooks)) {
      const hook = owner.hooks[key]
      if (hook && typeof hook.cleanup === 'function') hook.cleanup()
    }
    owner.hooks = {}
    owner.feed = undefined
  }
  function mount(props, prev) {
    let owner = prev || { hooks: {}, updates: 0, key: undefined }
    const host = registered.component(props)
    if (owner.key !== (host && host.props.key)) { unmount(owner); owner = { hooks: {}, updates: 0, key: host && host.props.key } }
    function render() {
      if (!host) return null
      current = owner; index = 0
      const out = host.type(host.props)
      current = null
      return out
    }
    return { owner, render, unmount: () => unmount(owner) }
  }
  return { mount, add, inject: registered.options.inject, chatDefs, divider: () => dividerRenderer, summaries, listState, subagentAddresses, timers }
}

// 展开函数组件（ReceiptPanel/ReceiptRow/EnvelopeToast 均无 hooks），便于断言 DOM 形状。
function deep(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(deep)
  let n = node
  if (typeof n.type === 'function') n = deep(n.type(n.props))
  return { ...n, children: (n.children || []).map(deep) }
}
const text = node => node === null || node === undefined || typeof node === 'boolean' ? ''
  : typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(text).join('')
  : (node.children || []).map(text).join('')
function findAll(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (node.props && pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}
const rows = panel => findAll(panel, n => 'data-supervisor-envelope-receipt' in n.props)
const groupsOf = panel => findAll(panel, n => 'data-supervisor-envelope-group' in n.props)
function openPanel(inst) {
  inst.render().children[0].props.onClick() // badge
  const layer = deep(inst.render().children[1])
  return findAll(layer, n => 'data-supervisor-envelope-panel' in n.props)[0]
}

test('普通会话不显示入口；主管识别（callback 或 eviction）才显示', () => {
  const { mount, add } = harness()
  add('N', [userEvent(1, '普通用户提问', 'user')])
  add('E', [])
  add('S', [userEvent(1, RICH, 'supervisor-callback')])
  add('V', [userEvent(1, EVICTION)])
  assert.equal(mount({ sessionId: 'N' }).render(), null)
  assert.equal(mount({ sessionId: 'E' }).render(), null)
  assert.equal(mount({ sessionId: 'missing' }).render(), null)
  const s = mount({ sessionId: 'S' }).render()
  assert.match(text(s.children[0]), /✉/)
  assert.equal(s.children[0].props['data-supervisor-envelope-badge'], '')
  assert.match(text(mount({ sessionId: 'V' }).render().children[0]), /✉/)
})
test('入口 order:-10 且 inject 兜底通道给 envelopeSessionId', () => {
  const { inject } = harness()
  assert.deepEqual(inject('A'), { envelopeSessionId: 'A' })
  assert.deepEqual(inject(null), { envelopeSessionId: '' })
})
test('来源分组卡片：组头含来源/员工，条间分隔，状态徽章与时间可辨', () => {
  const { mount, add } = harness()
  add('S', [
    userEvent(1, RICH, 'supervisor-callback'),
    userEvent(2, CALLBACK('child-1（worker）', 'failed', '第二次失败。'), 'supervisor-callback'),
    userEvent(3, EVICTION),
  ])
  const inst = mount({ sessionId: 'S' })
  const panel = openPanel(inst)
  const groups = groupsOf(panel)
  assert.equal(groups.length, 2)
  // child-2 的 eviction seq=3 比 child-1 的 seq=2 新 → child-2 组置顶。
  assert.deepEqual(Array.from(groups.map(g => g.props['data-supervisor-envelope-group'])), ['child-2', 'child-1'])
  assert.match(text(groups[1]), /worker/)
  assert.equal(rows(panel).length, 3)
  const badges = findAll(panel, n => n.props.className === 'status')
  assert.deepEqual(badges.map(b => b.props['data-status']).sort(), ['done', 'eviction', 'failed'])
  assert.ok(findAll(panel, n => n.props.className === 'time').length >= 3)
  assert.match(text(panel), /会话 S · 3 条/)
})
test('会话项主标题用任务标题，次行显示 agent 名，UUID 只留在 hover title', () => {
  const { mount, add } = harness()
  const child = '58e84d1c-7559-4d6a-bd52-98318c0b6d72'
  const titled = [
    '<supervisor-callback>',
    '下属会话：' + child + '（brand-apply）',
    '状态：done',
    '标题：落地 Tenon 品牌：改名+全套图标+重打包',
    '任务：落地 Tenon 品牌',
    '## 结果摘要',
    '已交付。',
    '</supervisor-callback>',
  ].join('\n')
  add('S', [userEvent(1, titled, 'supervisor-callback')])
  const panel = openPanel(mount({ sessionId: 'S' }))
  const [group] = groupsOf(panel)
  assert.match(text(group), /落地 Tenon 品牌：改名\+全套图标\+重打包/)
  assert.match(text(group), /brand-apply/)
  assert.doesNotMatch(text(group), new RegExp(child))
  const head = findAll(group, n => n.props.className === 'group-head')[0]
  assert.equal(head.props.title, 'brand-apply\n' + child)
})
test('会话标题缺失时主标题用「未命名任务」，agent 名次行；UUID 短码绝不当主标题', () => {
  const { mount, add } = harness()
  add('F', [
    userEvent(1, CALLBACK('child-4（fallback-agent）', 'done', '无标题。'), 'supervisor-callback'),
    userEvent(2, CALLBACK('abcdef12-3456-7890-abcd-ef1234567890', 'done', '无名字。'), 'supervisor-callback'),
  ])
  const panel = openPanel(mount({ sessionId: 'F' }))
  const [anonymous, named] = groupsOf(panel)
  assert.match(text(named), /未命名任务/)
  assert.match(text(named), /fallback-agent/)
  assert.doesNotMatch(text(named), /child-4/)
  assert.match(text(anonymous), /未命名任务/)
  assert.doesNotMatch(text(anonymous), /abcdef12/)
})
test('默认收拢 clamp4；点击单条展开 details/建议动作，再点收起，各条独立', () => {
  const { mount, add } = harness()
  add('S', [
    userEvent(1, RICH, 'supervisor-callback'),
    userEvent(2, CALLBACK('child-3', 'done', '另一条摘要。'), 'supervisor-callback'),
  ])
  const inst = mount({ sessionId: 'S' })
  // 新排序下 child-3（seq=2）在 child-1（seq=1）之前；按稳定键挑出 RICH 那条做展开断言。
  const pick = out => {
    const all = rows(out)
    const rich = all.find(r => r.props['data-supervisor-envelope-receipt'] === '1:supervisor-callback')
    return [rich, all.find(r => r !== rich)]
  }
  let panel = openPanel(inst)
  let [first, second] = pick(panel)
  assert.equal(first.props['data-open'], 'false')
  assert.ok(findAll(first, n => n.props.className === 'clamp4').length === 1)
  assert.doesNotMatch(text(panel), /A独有细节/)
  assert.doesNotMatch(text(panel), /复查/)
  first.props.onClick()
  panel = deep(inst.render().children[1]); [first, second] = pick(panel)
  assert.equal(first.props['data-open'], 'true')
  assert.equal(second.props['data-open'], 'false')
  assert.match(text(first), /A独有细节/)
  assert.match(text(first), /建议动作\n复查/)
  assert.doesNotMatch(text(second), /A独有细节/)
  second.props.onClick()
  panel = deep(inst.render().children[1]); [first, second] = pick(panel)
  assert.equal(first.props['data-open'], 'true')
  assert.equal(second.props['data-open'], 'true')
  first.props.onClick()
  panel = deep(inst.render().children[1]); [first, second] = pick(panel)
  assert.equal(first.props['data-open'], 'false')
  assert.equal(second.props['data-open'], 'true')
  assert.doesNotMatch(text(first), /A独有细节/)
})
test('长摘要收拢 200 字符 + clamp4，展开后完整不截断', () => {
  const { mount, add } = harness()
  const long = '字'.repeat(7000)
  add('S', [userEvent(1, CALLBACK('child-9', 'done', long, '## details\n' + long + '\n## 建议动作\n复查'), 'supervisor-callback')])
  const inst = mount({ sessionId: 'S' })
  let panel = openPanel(inst)
  let [row] = rows(panel)
  const clamp = findAll(row, n => n.props.className === 'clamp4')[0]
  assert.equal(text(clamp).length, 200)
  row.props.onClick()
  panel = deep(inst.render().children[1]); [row] = rows(panel)
  assert.match(text(row), new RegExp('字{7000}'))
  assert.match(text(row), /复查/)
})
test('历史回执不补弹；新终态弹 toast，running 静默登记且徽标不显示未读数', () => {
  const { mount, add } = harness()
  const feed = add('S', [userEvent(1, RICH, 'supervisor-callback')])
  const inst = mount({ sessionId: 'S' })
  assert.match(text(inst.render().children[0]), /✉ 回执/)
  assert.equal(findAll(deep(inst.render().children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  feed.set([userEvent(1, RICH, 'supervisor-callback'), userEvent(2, CALLBACK('child-1（worker）', 'failed', '新失败。'), 'supervisor-callback')])
  inst.render() // 效应内 setState，下一轮渲染可见（模拟 React 的重渲染）
  let out = inst.render()
  assert.match(text(out.children[0]), /✉ 回执/)
  assert.doesNotMatch(text(out.children[0]), /未读/)
  assert.equal(findAll(deep(out.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 1)
  feed.set([userEvent(1, RICH, 'supervisor-callback'), userEvent(2, CALLBACK('child-1（worker）', 'failed', '新失败。'), 'supervisor-callback'), userEvent(3, CALLBACK('child-1（worker）', 'running', '进行中。'), 'supervisor-callback')])
  inst.render()
  out = inst.render()
  // running 到达后不增加任何未读计数文本，徽标保持固定文案。
  assert.match(text(out.children[0]), /✉ 回执/)
  assert.doesNotMatch(text(out.children[0]), /未读/)
  assert.equal(findAll(deep(out.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 1)
  out.children[0].props.onClick() // 打开面板
  assert.match(text(inst.render().children[0]), /✉ 回执/)
  assert.doesNotMatch(text(inst.render().children[0]), /未读/)
})
test('并行 A/B 不串台；错标 binding/事件拒收；切换会话卸载旧订阅', () => {
  const { mount, add } = harness()
  const a = add('A', [userEvent(1, RICH, 'supervisor-callback')])
  const b = add('B', [userEvent(1, '普通提问', 'user')])
  const one = mount({ sessionId: 'A' })
  const two = mount({ sessionId: 'B' })
  assert.ok(one.render())
  assert.equal(two.render(), null)
  const panel = openPanel(one)
  assert.match(text(panel), /A独有细节|入口已注册/)
  const prev = two.owner.updates
  a.set([userEvent(1, RICH, 'supervisor-callback'), userEvent(2, CALLBACK('child-5', 'done', 'A新增。'), 'supervisor-callback')])
  assert.equal(two.owner.updates, prev)
  assert.equal(two.render(), null)
  two.unmount()
  // 错标 sessionId 的事件不进入 A 的面板。
  a.set([{ ...userEvent(3, CALLBACK('child-6', 'done', '外来事件。'), 'supervisor-callback'), sessionId: 'B' }])
  assert.equal(one.render(), null) // A 自己的回执被清空 → 启发式不再识别
  // binding.sessionId 不一致 → 拒收整个 binding。
  const c = add('C', [userEvent(1, RICH, 'supervisor-callback')])
  c.sessionId = 'other'
  assert.equal(mount({ sessionId: 'C' }).render(), null)
  // 会话切换：旧订阅卸载，迟到通知不再影响旧 owner。
  const a2 = add('A', [userEvent(1, RICH, 'supervisor-callback')])
  const first = mount({ sessionId: 'A' })
  first.render()
  const [late] = a2.listeners
  const next = mount({ sessionId: 'B' }, first.owner)
  next.render()
  assert.equal(a2.listeners.size, 0)
  assert.equal(b.listeners.size, 1)
  const before = next.owner.updates
  late()
  assert.equal(next.owner.updates, before)
  assert.equal(next.render(), null)
  next.unmount()
  assert.equal(b.listeners.size, 0)
})
test('chat 排他定义：隐藏原文并产出分割线节点（running 也产出）', () => {
  const { chatDefs } = harness()
  assert.equal(chatDefs.length, 1)
  assert.equal(chatDefs[0].target, 'chat')
  const match = chatDefs[0].match({ type: 'user/message', seq: 1, data: { content: '<supervisor-callback>\n状态：done' } })
  assert.equal(match.exclusive, true)
  assert.equal(chatDefs[0].match({ type: 'user/message', seq: 2, data: { content: '普通消息' } }), null)
  const def = chatDefs[0]
  const contextFor = (seq, text) => {
    const event = userEvent(seq, text, 'supervisor-callback').event
    const m = def.match(event)
    const state = def.start(null, { ...m, event })
    return { key: 'k' + seq, id: m.id, state, start: { location: { kind: 'session' } }, matches: [], current: event }
  }
  const done = def.buildViewNode(contextFor(2, RICH))
  assert.equal(done.kind, 'supervisor-receipt-divider')
  assert.equal(done.target, 'chat')
  assert.equal(done.visibility, 'visible')
  assert.equal(done.anchorSeq, 2)
  assert.equal(done.data.status, 'done')
  assert.deepEqual(done.location, { kind: 'session' })
  assert.equal(done.groupTree, 'turn') // 主流可见，不随回合折叠
  const running = def.buildViewNode(contextFor(3, CALLBACK('child-1', 'running', '进行中。')))
  assert.equal(running.kind, 'supervisor-receipt-divider') // running 也出分割线
  assert.equal(running.data.status, 'running')
  assert.equal(running.groupTree, 'turn')
  assert.equal(def.buildViewNode({ key: 'k', id: 'x', state: null }), null)
})
test('分割线渲染器：单条可见虚线 + 右端“回执”，role=separator，零流高', () => {
  const { divider } = harness()
  const renderer = divider()
  assert.equal(typeof renderer, 'function')
  const node = deep(renderer({ node: { data: { status: 'done', seq: 2 } } }))
  assert.equal(node.props['data-supervisor-envelope-divider'], '')
  assert.equal(node.props.role, 'separator')
  assert.equal(node.props['data-status'], 'done')
  assert.equal(text(node), '回执')
  // DOM 保留两条 .line 以维持既有结构；第二条由 CSS 隐藏，可见虚线只有 1 条。
  const lines = findAll(node, n => n.props.className === 'line')
  assert.equal(lines.length, 2)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \.line \+ \.label \+ \.line \{ display: none; \}/)
  // 零流高：外层 height:0，视觉行 .row 绝对定位，避免撑高聊天列触发贴底硬跳。
  const rows = findAll(node, n => n.props.className === 'row')
  assert.equal(rows.length, 1)
  assert.equal(findAll(rows[0], n => n.props.className === 'line').length, 2)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \{[^}]*height: 0/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \.row \{[^}]*position: absolute/)
  // 虚线：height 0 + border-top 1px dashed；不再用 height:1px + background。
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \.line \{[^}]*height: 0[^}]*border-top: 1px dashed currentColor/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \.line \{[^}]*background: none/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \.label \{[^}]*padding: 0 0 0 8px/)
})
test('A→B→A 不重弹已弹/历史通知；挂载后新事件仍弹', () => {
  const { mount, add } = harness()
  const a = add('A', [userEvent(1, RICH, 'supervisor-callback')])
  add('B', [userEvent(1, '普通提问', 'user')])
  const one = mount({ sessionId: 'A' })
  one.render() // 挂载：历史登记为已见，不补弹
  assert.equal(findAll(deep(one.render().children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  const two = () => [userEvent(1, RICH, 'supervisor-callback'), userEvent(2, CALLBACK('child-1（worker）', 'failed', '新失败。'), 'supervisor-callback')]
  a.set(two())
  one.render()
  let out = one.render()
  assert.equal(findAll(deep(out.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 1) // 新终态弹出
  assert.match(text(out.children[0]), /✉ 回执/)
  assert.doesNotMatch(text(out.children[0]), /未读/)
  // 切到 B 再切回 A：已弹过的 seq2 与历史 seq1 都不重弹。
  const atB = mount({ sessionId: 'B' }, one.owner)
  assert.equal(atB.render(), null)
  const back = mount({ sessionId: 'A' }, atB.owner)
  out = back.render()
  assert.match(text(out.children[0]), /✉ 回执/) // 徽标固定文案，无未读数
  assert.equal(findAll(deep(out.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  back.render()
  assert.equal(findAll(deep(back.render().children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  // 回到 A 之后到达的新事件仍然弹。
  a.set([...two(), userEvent(3, CALLBACK('child-1（worker）', 'done', '回到A后的新完成。'), 'supervisor-callback')])
  back.render()
  out = back.render()
  assert.equal(findAll(deep(out.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 1)
  assert.match(text(out.children[0]), /✉ 回执/)
  assert.doesNotMatch(text(out.children[0]), /未读/)
  back.unmount()
})
/* ------------------------------------------------------------------ */
/* 切回会话持久化 + 主流可见（groupTree）回归                            */
/* ------------------------------------------------------------------ */

// 宿主折叠语义复刻（只读参照，勿改宿主）：
// group-tree.ts:27 DEPTH；:35-37 isAtOrOutside 要求 groupTree 已定义。
const GROUP_DEPTH = { exchange: 0, input: 1, turn: 2, process: 3 }
const isAtOrOutside = (node, position) =>
  node.groupTree !== undefined && GROUP_DEPTH[node.groupTree] <= GROUP_DEPTH[position]
// ChatNodeSeat.tsx:75-117 在「切回会话、回合已完成」时的取值：
// foldCompleted=true, turnClosed=true → processWindowReady=true；
// liveProcess=false、interleavedInput=false、storedOpen=false → processOpen=false；
// 自定义 kind 非 assistant-step/turn-process → replyRow=false、ownsDisclosure=false。
function remountProcessHidden(node, spec) {
  const processMember = !isAtOrOutside(node, 'turn')
    && node.anchorSeq >= spec.processStartSeq
    && (spec.answerAnchorSeq === null || node.anchorSeq < spec.answerAnchorSeq)
  return processMember // foldable=processMember；processHidden=processMember&&!processOpen
}

test('groupTree=turn：切回后已完成回合折叠不吞分割线；缺省 groupTree 会被吞（回归对照）', () => {
  const { chatDefs } = harness()
  const def = chatDefs[0]
  const event = userEvent(5, RICH, 'supervisor-callback').event
  const m = def.match(event)
  const state = def.start(null, { ...m, event })
  // 回调落在回合内（steering）：location 为 turn 坐标，回合已完成。
  const context = { key: 'k5', id: m.id, state, start: { location: { kind: 'turn', turn: { turn: 1, status: 'closed' } } }, matches: [], current: event }
  const node = def.buildViewNode(context)
  const spec = { processStartSeq: 2, answerAnchorSeq: 9 }
  assert.equal(node.anchorSeq, 5)
  assert.equal(remountProcessHidden(node, spec), false) // 修复后：主流直接可见
  const legacy = { ...node }; delete legacy.groupTree
  assert.equal(remountProcessHidden(legacy, spec), true) // 旧行为：被折进 process 区（消失根因）
  // presentationPosition（chat-snapshot-builder.ts:498-512）：isAtOrOutside('turn') 节点保持原 anchorSeq。
  assert.equal(isAtOrOutside(node, 'turn'), true)
  assert.equal(isAtOrOutside(node, 'input'), false) // 不冒充回合输入，不撑开回合
  assert.equal(isAtOrOutside(node, 'exchange'), false) // 不另开交换组
})

// 模拟 assembler.replaceWindow 的历史重放：清空 contexts 后按 seq 逐条 match/start/buildViewNode。
function replayChatNodes(def, entries, location) {
  const nodes = []
  const sorted = entries.map(e => e.event || e).sort((a, b) => a.seq - b.seq)
  for (const event of sorted) {
    const m = def.match(event)
    if (m === null) continue
    const state = def.start(null, { ...m, event })
    const context = { key: def.kind + ':' + m.id, id: m.id, state, start: { location }, matches: [], current: event }
    const node = def.buildViewNode(context)
    if (node !== null) nodes.push(node)
  }
  return nodes
}

test('A→B→A：历史重放分割线节点仍存在且 visible、key/anchorSeq 稳定；面板历史仍在；不补弹', () => {
  const { mount, add, chatDefs } = harness()
  const def = chatDefs[0]
  const history = [
    userEvent(1, RICH, 'supervisor-callback'),
    userEvent(4, CALLBACK('child-1（worker）', 'failed', '第二次失败。'), 'supervisor-callback'),
  ]
  const a = add('A', history)
  add('B', [userEvent(1, '普通提问', 'user')])
  const turnLocation = { kind: 'turn', turn: { turn: 1, status: 'closed' } }
  const before = replayChatNodes(def, a.eventSource.getSnapshot().entries, turnLocation)
  assert.equal(before.length, 2)
  const one = mount({ sessionId: 'A' })
  one.render()
  const atB = mount({ sessionId: 'B' }, one.owner)
  assert.equal(atB.render(), null)
  const back = mount({ sessionId: 'A' }, atB.owner)
  const out = back.render()
  // 切回后重放：节点逐一等价（key/anchorSeq/visibility/groupTree 稳定）。
  const after = replayChatNodes(def, a.eventSource.getSnapshot().entries, turnLocation)
  assert.deepEqual(after, before)
  for (const node of after) {
    assert.equal(node.visibility, 'visible')
    assert.equal(node.groupTree, 'turn')
    assert.equal(remountProcessHidden(node, { processStartSeq: 0, answerAnchorSeq: null }), false)
  }
  // 面板历史仍按来源分组可见。
  const panel = openPanel(back)
  assert.equal(rows(panel).length, 2)
  assert.equal(groupsOf(panel)[0].props['data-supervisor-envelope-group'], 'child-1')
  // 不补弹历史 toast。
  assert.equal(findAll(deep(out.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 0)
  // 切回后新 live 终态仍弹；running 只出分割线不弹。
  a.set([...history, userEvent(6, CALLBACK('child-1（worker）', 'done', '切回后新完成。'), 'supervisor-callback')])
  back.render()
  let live = back.render()
  assert.equal(findAll(deep(live.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 1)
  a.set([...history, userEvent(6, CALLBACK('child-1（worker）', 'done', '切回后新完成。'), 'supervisor-callback'), userEvent(7, CALLBACK('child-1（worker）', 'running', '进行中。'), 'supervisor-callback')])
  back.render()
  live = back.render()
  assert.equal(findAll(deep(live.children[1]), n => 'data-supervisor-envelope-toast' in n.props).length, 1)
  const replayed = replayChatNodes(def, a.eventSource.getSnapshot().entries, turnLocation)
  assert.equal(replayed.length, 4) // running 也出分割线
  assert.equal(replayed[3].data.status, 'running')
  back.unmount()
})

test('readReceipt 兼容 data.message.content 历史形状（与 receiptText 同规）', () => {
  const { chatDefs } = harness()
  const def = chatDefs[0]
  const event = {
    type: 'user/message', seq: 8, time: 1700000000008,
    data: { message: { id: 'h8', content: [{ type: 'text', text: RICH }], source: { kind: 'supervisor-callback' } } },
  }
  const m = def.match(event)
  assert.ok(m !== null)
  assert.equal(m.id, 'h8')
  assert.equal(m.exclusive, true)
  const state = def.start(null, { ...m, event })
  assert.equal(state.status, 'done')
  const node = def.buildViewNode({ key: 'k8', id: m.id, state, start: { location: { kind: 'session' } }, matches: [], current: event })
  assert.equal(node.anchorSeq, 8)
  assert.equal(node.groupTree, 'turn')
  // 仅标签命中（无 source.kind）的 message 形状也认。
  const tagOnly = { type: 'user/message', seq: 9, data: { message: { content: [{ type: 'text', text: CALLBACK('child-2', 'done', 'ok') }] } } }
  assert.ok(def.match(tagOnly) !== null)
})

/* ------------------------------------------------------------------ */
/* 宿主原生子代理通知：首帧 claim + 主管会话隔离 + 面板归组 + 重放保留     */
/* ------------------------------------------------------------------ */

const noticeEvent = (seq, kind, extra = {}, sessionId = 'SUP') => ({
  type: 'user/message', seq, sessionId, time: 1700000000000 + seq,
  data: {
    id: 'n' + seq,
    content: [{ type: 'text', text: kind === 'subagent-settled'
      ? 'Background subagent worker finished. Its closing message: 结果'
      : 'Agent worker sent a message: <supervisor-callback>\n状态：done\n</supervisor-callback>' }],
    source: { kind, senderSessionId: 'child-9', ...extra },
  },
})
const receiptEvent = (seq, sessionId) => ({
  type: 'user/message', seq, sessionId, time: 1700000000000 + seq,
  data: { id: 'r' + seq, content: [{ type: 'text', text: CALLBACK('child-1', 'done', 'ok') }], source: { kind: 'supervisor-callback' } },
})

test('已知非 subagent 发送方（lead）的 agent-message 不 claim；settled 形状判据无条件 claim', () => {
  const { chatDefs, summaries, listState } = harness()
  const def = chatDefs[0]
  // 发送方是 lead：列表 pending 且缺席 → 保守不 claim（子代理会话收 lead 消息保留原始卡片）。
  assert.equal(def.match(noticeEvent(1, 'agent-message', { senderSessionId: 'LEAD' })), null)
  // subagent-settled 是 runtime 子代理终结通知，只投递给该子代理的主管 → 无条件 claim，
  // 不依赖 sessions.list（首帧列表未到也不闪原始卡）。
  assert.ok(def.match(noticeEvent(2, 'subagent-settled', { stopReason: 'completed', senderSessionId: 'LEAD' })) !== null)
  assert.ok(def.match(noticeEvent(3, 'subagent-settled', { stopReason: 'completed', senderSessionId: undefined })) !== null)
  // 列表 pending、发送方缺席 → agent-message 不做缺席推断。
  assert.equal(def.match(noticeEvent(4, 'agent-message', { senderSessionId: 'UNKNOWN' })), null)
  // 列表里 origin 非 subagent（已知根会话）→ 即使 ready 也不 claim。
  summaries['LEAD'] = { origin: 'user' }
  listState.phase = 'ready'
  assert.equal(def.match(noticeEvent(5, 'agent-message', { senderSessionId: 'LEAD' })), null)
})

test('首帧闪现回归：切换瞬间子代理行未入 byId，ready 缺席推断 + subagentAddress 双保险仍首帧 claim', () => {
  const { chatDefs, listState, subagentAddresses } = harness()
  const def = chatDefs[0]
  // 真实闪现根因（service.ts:638-711）：切换到主管会话首帧，子代理行靠父 projection/catalog
  // 异步补齐，byId 只有根会话。ready 列表含全部根会话 → 缺席发送方必为子代理。
  listState.byId = { LEAD: { origin: 'user' } }
  listState.phase = 'ready'
  const ev = noticeEvent(7, 'agent-message', { senderSessionId: 'child-late' })
  const m = def.match(ev)
  assert.ok(m !== null && m.exclusive === true, 'ready 缺席推断首帧 claim')
  const node = def.buildViewNode({ key: 'k:' + m.id, id: m.id, state: def.start(null, { ...m, event: ev }), start: { location: { kind: 'session' } }, matches: [], current: ev })
  assert.equal(node.kind, 'supervisor-receipt-divider')
  assert.equal(node.visibility, 'visible')
  assert.equal(node.anchorSeq, 7)
  // 列表仍 pending（首载）但 subagentAddress 已知（service.ts:356-358 同步）→ 正证据 claim。
  listState.phase = 'pending'
  subagentAddresses.add('child-addr')
  assert.ok(def.match(noticeEvent(8, 'agent-message', { senderSessionId: 'child-addr' })) !== null)
  // settled 在列表全空 + pending 时也无条件 claim。
  listState.byId = {}
  assert.ok(def.match(noticeEvent(9, 'subagent-settled', { stopReason: 'completed', senderSessionId: 'child-x' })) !== null)
})

test('team-message：正证据 claim 并归组；根会话发送方/缺席发送方不 claim（不做缺席推断）', () => {
  const { chatDefs, summaries, listState } = harness()
  const def = chatDefs[0]
  const teamEvent = (seq, senderId) => ({
    type: 'user/message', seq, sessionId: 'SUP', time: 1700000000000 + seq,
    data: { id: 't' + seq, content: [{ type: 'text', text: '队友汇报：完成' }], source: { kind: 'team-message', teamId: 'team-1', messageId: 'm' + seq, senderId, senderName: 'peer' } },
  })
  // 发送方是已知子代理（origin 正证据）→ claim。
  const m = def.match(teamEvent(1, 'child-9'))
  assert.ok(m !== null && m.exclusive === true)
  assert.equal(def.start(null, { ...m, event: teamEvent(1, 'child-9') }).seq, 1)
  // 发送方是根会话团队成员（origin 非 subagent）→ 不 claim。
  summaries['root-peer'] = { origin: 'user' }
  assert.equal(def.match(teamEvent(2, 'root-peer')), null)
  // ready 列表缺席也不推断（team 成员可能是未入表的根会话，保守保留原始卡）。
  listState.phase = 'ready'
  assert.equal(def.match(teamEvent(3, 'unknown-peer')), null)
  // 面板归组：正证据 team-message 进面板，childId 取 senderId。
  api.markSupervisor('SUP-T')
  const entries = [{ type: 'event', event: { ...teamEvent(4, 'child-9'), sessionId: 'SUP-T' } }]
  const items = api.collectHostNotices(entries, 'SUP-T')
  assert.equal(items.length, 1)
  assert.equal(items[0].childId, 'child-9')
  assert.equal(items[0].tag, 'host-notice')
})

test('宿主原生通知首帧即 claim 并产出 visible 分割线（无需回执先行登记）', () => {
  const { chatDefs } = harness()
  const def = chatDefs[0]
  // 回归根因：真实宿主 SessionEvent 无 sessionId，旧 gate supervisorSessions.has(event.sessionId)
  // 恒 false。新判据按 senderSessionId 查 sessions.list origin，首帧 live 即命中。
  const cases = [
    ['subagent-settled', { stopReason: 'completed' }, 'done'],
    ['subagent-settled', { stopReason: 'aborted' }, 'aborted'],
    ['subagent-settled', { stopReason: 'error' }, 'failed'],
    ['subagent-settled', { stopReason: 'max-tokens' }, 'failed'],
    ['subagent-settled', {}, ''],
    ['agent-message', {}, 'done'],
  ]
  for (const [kind, extra, status] of cases) {
    const ev = noticeEvent(6, kind, extra)
    const m = def.match(ev)
    assert.ok(m !== null && m.exclusive === true, kind + ' 首帧 claim')
    const state = def.start(null, { ...m, event: ev })
    assert.equal(state.status, status)
    const node = def.buildViewNode({ key: 'k:' + m.id, id: m.id, state, start: { location: { kind: 'session' } }, matches: [], current: ev })
    assert.equal(node.kind, 'supervisor-receipt-divider')
    assert.equal(node.visibility, 'visible')
    assert.equal(node.groupTree, 'turn')
    assert.equal(node.anchorSeq, 6)
  }
})

test('collectHostNotices 仅主管会话、错标 sessionId 拒收、按 senderSessionId 归组', () => {
  api.markSupervisor('SUP2')
  const entries = [{ type: 'event', event: noticeEvent(1, 'subagent-settled', { stopReason: 'completed' }, 'SUP2') }]
  assert.equal(api.collectHostNotices(entries, 'SUP2').length, 1)
  assert.equal(api.collectHostNotices(entries, 'OTHER').length, 0)
  assert.equal(api.collectHostNotices([{ ...entries[0], sessionId: 'X' }], 'SUP2').length, 0)
  const item = api.collectHostNotices(entries, 'SUP2')[0]
  assert.equal(item.tag, 'host-notice')
  assert.equal(item.childId, 'child-9')
  assert.equal(item.status, 'done')
  assert.equal(api.collectHostNotices(entries, 'SUP2')[0].summary.length > 0, true)
})

test('面板历史含宿主原生通知并按 senderSessionId 归组；不弹 toast', () => {
  const { mount, add, chatDefs } = harness()
  const def = chatDefs[0]
  const entries = [
    userEvent(1, RICH, 'supervisor-callback'),
    { type: 'event', event: noticeEvent(2, 'subagent-settled', { stopReason: 'completed' }) },
    { type: 'event', event: noticeEvent(3, 'agent-message') },
  ]
  add('SUP', entries)
  // 重放登记（等价于会话挂载时 replaceWindow 的 match 重放）：回执先登记 SUP。
  for (const entry of entries) def.match(entry.event)
  const m = mount({ sessionId: 'SUP' })
  const out = deep(m.render())
  const badge = findAll(out, n => n.props && n.props['data-supervisor-envelope-badge'] !== undefined)[0]
  assert.ok(badge, '主管徽标存在')
  badge.props.onClick()
  const out2 = deep(m.render())
  const panel = findAll(out2, n => n.props && n.props['data-supervisor-envelope-panel'] !== undefined)[0]
  assert.ok(panel, '面板存在')
  const groups = findAll(panel, n => n.props && n.props['data-supervisor-envelope-group'] !== undefined)
  const g9 = groups.find(g => g.props['data-supervisor-envelope-group'] === 'child-9')
  assert.ok(g9, '宿主通知按 senderSessionId 归组')
  assert.equal(findAll(g9, n => n.props && n.props['data-supervisor-envelope-receipt'] !== undefined).length, 2)
  assert.equal(findAll(out2, n => n.props && n.props['data-supervisor-envelope-toast'] !== undefined).length, 0)
})

test('切回会话重放：宿主原生通知分割线仍在且 visible、anchorSeq 稳定', () => {
  const { chatDefs } = harness()
  const def = chatDefs[0]
  const entries = [
    { type: 'event', event: receiptEvent(1, 'SUP') },
    { type: 'event', event: noticeEvent(2, 'subagent-settled', { stopReason: 'completed' }) },
    { type: 'event', event: noticeEvent(3, 'agent-message') },
  ]
  const first = replayChatNodes(def, entries, { kind: 'session' })
  const second = replayChatNodes(def, entries, { kind: 'session' })
  assert.equal(first.length, 3)
  assert.equal(second.length, 3)
  for (const nodes of [first, second]) {
    assert.ok(nodes.every(n => n.kind === 'supervisor-receipt-divider' && n.visibility === 'visible'))
    assert.deepEqual(nodes.map(n => n.anchorSeq), [1, 2, 3])
  }
})

test('回归：已终结子代理重复 done 的第二轮 settled 首帧即分割线（无回执、无登记、事件无 sessionId）', () => {
  const { chatDefs } = harness()
  const def = chatDefs[0]
  // 真实宿主形状：SessionEvent 无 sessionId 字段（dsh-session/src/types.ts:506-529）。
  // 主管向已终结子代理再发消息 → 子代理重复 done → 第二条 subagent-settled（同 senderSessionId）。
  const strip = ev => { const { sessionId, ...rest } = ev; return rest }
  const entries = [
    { type: 'event', event: strip(noticeEvent(10, 'subagent-settled', { stopReason: 'completed' })) },
    { type: 'event', event: strip(noticeEvent(11, 'agent-message', {})) },
    { type: 'event', event: strip(noticeEvent(12, 'subagent-settled', { stopReason: 'completed' })) },
  ]
  // 全程不投递回执、不 markSupervisor：旧实现此处全部漏 claim（原始卡片闪现）。
  const first = replayChatNodes(def, entries, { kind: 'session' })
  const second = replayChatNodes(def, entries, { kind: 'session' })
  assert.equal(first.length, 3)
  assert.equal(second.length, 3)
  for (const nodes of [first, second]) {
    assert.ok(nodes.every(n => n.kind === 'supervisor-receipt-divider' && n.visibility === 'visible'))
    assert.deepEqual(nodes.map(n => n.anchorSeq), [10, 11, 12])
  }
  // live 单帧：第二轮 settled 直接 match 命中（exclusive），状态 done。
  const m = def.match(entries[2].event)
  assert.ok(m !== null && m.exclusive === true)
  assert.equal(def.start(null, { ...m, event: entries[2].event }).status, 'done')
})

/* ------------------------------------------------------------------ */
/* 回执排序：组间按最新一条置顶、组内新→旧、每会话最多 3 条            */
/* ------------------------------------------------------------------ */

test('会话组按「该会话最新一条回执」从新到旧：补发新回执的旧会话回到最上面', () => {
  const mk = (seq, childId) => ({ seq, tag: 'supervisor-callback', childId, name: '', kind: 'callback', status: 'done', summary: 's', raw: 'r', time: 1000 + seq })
  const groups = api.groupReceipts([mk(1, 'old'), mk(2, 'mid'), mk(3, 'old'), mk(9, 'late')])
  assert.deepEqual(Array.from(groups.map(g => g.source)), ['late', 'old', 'mid'])
  assert.equal(groups[1].latest, 3)
  assert.deepEqual(Array.from(groups[1].items.map(r => r.seq)), [3, 1])
})

test('会话内回执从新到旧；每会话最多 3 条，其余只报「还有 N 条」', () => {
  const { mount, add } = harness()
  const cb = (child, title, seq) => [
    '<supervisor-callback>',
    '下属会话：' + child + '（agent-' + child + '）',
    '状态：done',
    '标题：' + title,
    '## 结果摘要',
    '摘要' + seq,
    '</supervisor-callback>',
  ].join('\n')
  add('S', [1, 3, 5, 7, 9].map(seq => userEvent(seq, cb('a', '任务' + seq, seq), 'supervisor-callback'))
    .concat([userEvent(6, cb('b', '任务6', 6), 'supervisor-callback')]))
  const panel = openPanel(mount({ sessionId: 'S' }))
  const groups = groupsOf(panel)
  assert.deepEqual(Array.from(groups.map(g => g.props['data-supervisor-envelope-group'])), ['a', 'b'])
  const groupA = groups[0]
  assert.deepEqual(
    Array.from(rows(groupA).map(r => r.props['data-supervisor-envelope-receipt'])),
    ['9:supervisor-callback', '7:supervisor-callback', '5:supervisor-callback'])
  assert.match(text(groupA), /5 条/)
  assert.match(text(groupA), /还有 2 条更早回执/)
  assert.equal(rows(panel).length, 4)
})

/* ------------------------------------------------------------------ */
/* 会话头命名：任务标题 / agent 英文名，UUID 短码绝不当主标题           */
/* ------------------------------------------------------------------ */

test('宿主英文完成通知解析 agent 名作次行；无标题时主标题为「未命名任务」', () => {
  const { mount, add } = harness()
  const child = '71d9ebf3-d919-4c91-b829-206bbf24a9cf'
  add('SUP-N', [
    userEvent(1, RICH, 'supervisor-callback'),
    {
      type: 'event',
      event: {
        type: 'user/message', seq: 2, sessionId: 'SUP-N', time: 1700000000002,
        data: {
          id: 'n2',
          content: [{ type: 'text', text: 'Background subagent tunneldeck-orphans finished and will do no further work unless you send it more.\n\nIts closing message:\n完成。' }],
          source: { kind: 'subagent-settled', stopReason: 'completed', senderSessionId: child },
        },
      },
    },
  ])
  const panel = openPanel(mount({ sessionId: 'SUP-N' }))
  const group = groupsOf(panel).find(g => g.props['data-supervisor-envelope-group'] === child)
  assert.ok(group, '宿主通知按 senderSessionId 成组')
  assert.match(text(group), /未命名任务/)
  assert.match(text(group), /tunneldeck-orphans/)
  assert.doesNotMatch(text(group), /71d9ebf3/)
})

test('父会话 subagentCatalog 恢复中文任务标题与英文名（71d9ebf3 那条回执）', () => {
  const { mount, add, listState } = harness()
  const child = '71d9ebf3-d919-4c91-b829-206bbf24a9cf'
  listState.projectionsBySession = {
    'SUP-C': {
      values: {
        subagentCatalog: [{
          id: child,
          createdAt: 1797138390964,
          mode: 'continuable',
          label: 'TunnelDeck：清理孤儿 cloudflared + 检测与启动去重',
          name: 'tunneldeck-orphans',
        }],
      },
      state: 'ready',
      error: null,
    },
  }
  add('SUP-C', [
    userEvent(1, RICH, 'supervisor-callback'),
    { type: 'event', event: noticeEvent(2, 'subagent-settled', { stopReason: 'completed', senderSessionId: child }, 'SUP-C') },
  ])
  const panel = openPanel(mount({ sessionId: 'SUP-C' }))
  const group = groupsOf(panel).find(g => g.props['data-supervisor-envelope-group'] === child)
  assert.ok(group)
  assert.match(text(group), /TunnelDeck：清理孤儿 cloudflared \+ 检测与启动去重/)
  assert.match(text(group), /tunneldeck-orphans/)
  assert.doesNotMatch(text(group), /71d9ebf3/)
})

/* ------------------------------------------------------------------ */
/* watchdog 检查单 / 超时提醒：收成回执，不混同完成回执                  */
/* ------------------------------------------------------------------ */

const CHECK_TEXT = tickets => [
  '<supervisor-check>',
  '你有 ' + tickets.length + ' 张到期检查单（本次最多 3 张，其余 0 张排队）。',
  '请用 supervisor_check_report 逐张关闭；用 supervisor_status 核对。',
  '',
  ...tickets.flatMap(ticket => [
    '### 检查单 ' + ticket.index + '/' + tickets.length,
    '- 检查单 ID：' + ticket.id,
    '- 下属会话：' + ticket.child,
    '- 标题：' + (ticket.title === undefined ? '(未命名)' : ticket.title),
    '- 派发时间：2026-12-13T05:00:00.000Z',
    '- 已等待：' + ticket.wait + ' 分钟',
    '- 第 ' + ticket.attempt + ' 次提醒',
    '',
  ]),
  '回报取值：running / resumed / stalled / done / blocked / need-approval。',
  '</supervisor-check>',
].join('\n')

const REMINDER_TEXT = [
  '<supervisor-reminder>',
  '以下检查单仍未回报（第 3 次提醒）：',
  '- ck-9 · 下属 child-3 · 已等待 50 分钟 · 第 3 次提醒',
  '- ck-10 · 下属 child-4 · 已等待 20 分钟 · 第 2 次提醒',
  '请尽快回报；若已无法继续，请回报 blocked 并说明原因。',
  '</supervisor-reminder>',
].join('\n')

const TITLED_CALLBACK = (child, title, summary) => [
  '<supervisor-callback>',
  '下属会话：' + child,
  '状态：done',
  '标题：' + title,
  '任务：' + title,
  '## 结果摘要',
  summary,
  '</supervisor-callback>',
].join('\n')

test('超时检查单解析为独立回执：一消息多票、字段归组、稳定键唯一', () => {
  const text = CHECK_TEXT([
    { index: 1, id: 'ck-1', child: 'child-3（worker）', title: '复核超时检查单展示', wait: 45, attempt: 2 },
    { index: 2, id: 'ck-2', child: 'child-3（worker）', title: '补跑回归', wait: 12, attempt: 1 },
  ])
  const receipts = api.collectReceipts([userEvent(6, text, 'supervisor-callback')])
  assert.equal(receipts.length, 2)
  assert.deepEqual(Array.from(receipts.map(r => r.kind)), ['check', 'check'])
  assert.deepEqual(Array.from(receipts.map(r => r.status)), ['check', 'check'])
  assert.deepEqual(Array.from(receipts.map(r => r.checkId)), ['ck-1', 'ck-2'])
  assert.equal(receipts[0].childId, 'child-3')
  assert.equal(receipts[0].name, 'worker')
  assert.equal(receipts[0].title, '复核超时检查单展示')
  assert.equal(receipts[0].summary, '已等待 45 分钟 · 第 2 次提醒')
  assert.equal(api.receiptKey(receipts[0]), '6:supervisor-check#0')
  assert.equal(api.receiptKey(receipts[1]), '6:supervisor-check#1')
  const groups = api.groupReceipts(receipts)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].source, 'child-3')
  assert.equal(groups[0].title, '复核超时检查单展示')
})

test('检查单 + 完成回调 + 超时提醒混排：组间/组内从新到旧，徽章与图标可区分', () => {
  const { mount, add } = harness()
  add('S', [
    userEvent(1, TITLED_CALLBACK('child-4（reviewer）', '完成后端接口实现', '已交付。'), 'supervisor-callback'),
    userEvent(2, CHECK_TEXT([
      { index: 1, id: 'ck-9', child: 'child-3（worker）', title: '复核超时检查单展示', wait: 45, attempt: 2 },
    ]), 'supervisor-callback'),
    userEvent(3, [
      '<supervisor-reminder>',
      '以下检查单仍未回报（第 3 次提醒）：',
      '- ck-9 · 下属 child-3 · 已等待 50 分钟 · 第 3 次提醒',
      '</supervisor-reminder>',
    ].join('\n'), 'supervisor-callback'),
  ])
  const panel = openPanel(mount({ sessionId: 'S' }))
  const groups = groupsOf(panel)
  // child-3 的最新一条是 seq=3 的再提醒 → 置顶；child-4 的完成回执 seq=1 次之。
  assert.deepEqual(Array.from(groups.map(g => g.props['data-supervisor-envelope-group'])), ['child-3', 'child-4'])
  assert.match(text(groups[0]), /复核超时检查单展示/)
  assert.match(text(groups[0]), /worker/)
  assert.match(text(groups[1]), /完成后端接口实现/)
  // child-3 组内：再提醒 seq=3 在检查单 seq=2 之前。
  assert.deepEqual(Array.from(rows(panel).map(r => r.props['data-supervisor-envelope-receipt'])),
    ['3:supervisor-reminder#0', '2:supervisor-check#0', '1:supervisor-callback'])
  assert.deepEqual(Array.from(rows(panel).map(r => r.props['data-kind'])), ['reminder', 'check', 'callback'])
  const badges = findAll(panel, n => n.props.className === 'status')
  assert.deepEqual(Array.from(badges.map(b => b.props['data-status'])), ['reminder', 'check', 'done'])
  assert.deepEqual(Array.from(badges.map(text)), ['超时提醒', '待回报', '完成'])
  assert.deepEqual(Array.from(findAll(panel, n => n.props.className === 'row-env').map(text)), ['⏰', '⏱', '✉'])
  assert.equal(rows(panel)[0].props.title, '检查单 ck-9')
  assert.match(text(panel), /会话 S · 3 条/)
})

test('检查单/提醒缺标题时显示「未命名任务」，UUID 短码不出现在会话头', () => {
  const { mount, add } = harness()
  const uuidA = '58e84d1c-7559-4d6a-bd52-98318c0b6d72'
  const uuidB = 'abcdef12-3456-7890-abcd-ef1234567890'
  add('F', [
    userEvent(1, CHECK_TEXT([{ index: 1, id: 'ck-3', child: uuidA, wait: 30, attempt: 1 }]), 'supervisor-callback'),
    userEvent(2, CALLBACK('child-4（fallback-agent）', 'done', '无标题。'), 'supervisor-callback'),
    userEvent(3, [
      '<supervisor-reminder>',
      '以下检查单仍未回报（第 2 次提醒）：',
      '- ck-4 · 下属 ' + uuidB + ' · 已等待 20 分钟 · 第 2 次提醒',
      '</supervisor-reminder>',
    ].join('\n'), 'supervisor-callback'),
  ])
  const panel = openPanel(mount({ sessionId: 'F' }))
  const groups = groupsOf(panel)
  assert.deepEqual(Array.from(groups.map(g => g.props['data-supervisor-envelope-group'])), [uuidB, 'child-4', uuidA])
  for (const group of groups) assert.match(text(group), /未命名任务/)
  assert.match(text(groups[1]), /fallback-agent/)
  assert.doesNotMatch(text(panel), /58e84d1c/)
  assert.doesNotMatch(text(panel), /abcdef12/)
})

test('再提醒逐行解析；检查单/提醒与回执同款：claim 隐藏 + 出虚线节点，面板仍收集', () => {
  const receipts = api.collectReceipts([userEvent(4, REMINDER_TEXT, 'supervisor-callback')])
  assert.equal(receipts.length, 2)
  assert.deepEqual(Array.from(receipts.map(r => r.checkId)), ['ck-9', 'ck-10'])
  assert.deepEqual(Array.from(receipts.map(r => r.childId)), ['child-3', 'child-4'])
  assert.equal(receipts[0].summary, '已等待 50 分钟 · 第 3 次提醒')
  assert.equal(receipts[1].summary, '已等待 20 分钟 · 第 2 次提醒')
  assert.equal(api.receiptKey(receipts[1]), '4:supervisor-reminder#1')
  // chat 首帧 claim：首标签即 watchdog 提醒，状态为 reminder。
  const claimed = api.readReceipt({ type: 'user/message', data: { content: [{ type: 'text', text: REMINDER_TEXT }] } })
  assert.equal(claimed.status, 'reminder')
  assert.equal(claimed.kind, 'reminder')
  const { chatDefs } = harness()
  const def = chatDefs[0]
  const contextFor = (seq, text) => {
    const event = userEvent(seq, text, 'supervisor-callback').event
    const m = def.match(event)
    const state = def.start(null, { ...m, event })
    return { key: 'k' + seq, id: m.id, state, start: { location: { kind: 'session' } }, matches: [], current: event }
  }
  const checkText = CHECK_TEXT([{ index: 1, id: 'ck-9', child: 'child-3', title: '复核超时检查单展示', wait: 45, attempt: 2 }])
  // (a) 消息被 exclusive claim（原文隐藏），(b) 产出与回执同款的 divider 节点：
  // data-status 保留 check / reminder，供分割线标签的状态色命中。
  const checkClaim = def.match(userEvent(5, checkText, 'supervisor-callback').event)
  assert.equal(checkClaim.exclusive, true)
  const checkNode = def.buildViewNode(contextFor(5, checkText))
  assert.equal(checkNode.kind, 'supervisor-receipt-divider')
  assert.equal(checkNode.target, 'chat')
  assert.equal(checkNode.visibility, 'visible')
  assert.equal(checkNode.groupTree, 'turn') // 与回执同款：留在主流，不折进 process 区
  assert.equal(checkNode.anchorSeq, 5)
  assert.equal(checkNode.data.status, 'check')
  const reminderClaim = def.match(userEvent(6, REMINDER_TEXT, 'supervisor-callback').event)
  assert.equal(reminderClaim.exclusive, true)
  const reminderNode = def.buildViewNode(contextFor(6, REMINDER_TEXT))
  assert.equal(reminderNode.kind, 'supervisor-receipt-divider')
  assert.equal(reminderNode.visibility, 'visible')
  assert.equal(reminderNode.anchorSeq, 6)
  assert.equal(reminderNode.data.status, 'reminder')
  // (c) 回执面板仍能收集到检查单（countReceipts 与组逻辑不看 chat 节点）。
  const panelReceipts = api.collectReceipts([userEvent(7, checkText, 'supervisor-callback')])
  assert.equal(panelReceipts.length, 1)
  assert.equal(panelReceipts[0].kind, 'check')
  assert.equal(api.receiptKey(panelReceipts[0]), '7:supervisor-check#0')
  // divider 组件承载 check/reminder 标签与状态色（现在由 chat 直接使用）。
  const { divider } = harness()
  const renderer = divider()
  const check = deep(renderer({ node: { data: { status: api.CHECK_STATUS } } }))
  assert.equal(check.props['aria-label'], '检查单')
  assert.equal(check.props['data-status'], 'check')
  assert.equal(text(check), '检查单')
  const reminder = deep(renderer({ node: { data: { status: api.REMINDER_STATUS } } }))
  assert.equal(reminder.props['aria-label'], '超时提醒')
  assert.equal(reminder.props['data-status'], 'reminder')
  assert.equal(text(reminder), '超时提醒')
  // 上屏文案不得出现英文：watchdog 状态键只留在 data-* 属性上。
  assert.doesNotMatch(text(check), /[A-Za-z]/)
  assert.doesNotMatch(text(reminder), /[A-Za-z]/)
  assert.match(api.LAYER_CSS, /\.status\[data-status="check"\][^}]*brand-primary/)
  assert.match(api.LAYER_CSS, /\.receipt\[data-kind="reminder"\]/)
})

test('检查单/超时提醒分割线：单条可见虚线 + 标签贴右 + 零流高；一消息多票只出一条线、面板仍全收', () => {
  const { divider, chatDefs } = harness()
  const renderer = divider()
  const render = status => deep(renderer({ node: { data: { status } } }))
  const cases = [[api.CHECK_STATUS, '检查单'], [api.REMINDER_STATUS, '超时提醒']]
  for (const [status, label] of cases) {
    const node = render(status)
    assert.equal(node.props['data-supervisor-envelope-divider'], '')
    assert.equal(node.props['data-status'], status)
    assert.equal(node.props.role, 'separator')
    assert.equal(node.props['aria-label'], label)
    assert.equal(text(node), label)
    // DOM 仍保留两条 .line（回执同款结构），第二条由 CSS 隐藏 → 可见虚线恰好 1 条。
    const cssHidesSecond = /\[data-supervisor-envelope-divider\] \.line \+ \.label \+ \.line \{ display: none; \}/.test(api.LAYER_CSS)
    const lines = findAll(node, n => n.props.className === 'line')
    assert.equal(lines.length, 2)
    assert.equal(lines.length - (cssHidesSecond ? 1 : 0), 1)
    // 虚线：height 0 + border-top 1px dashed（不是实线/背景色块）。
    const lineRule = /\[data-supervisor-envelope-divider\] \.line \{([^}]*)\}/.exec(api.LAYER_CSS)
    assert.ok(lineRule)
    assert.match(lineRule[1], /height: 0/)
    assert.match(lineRule[1], /border-top: 1px dashed currentColor/)
    assert.match(lineRule[1], /background: none/)
    // 标签贴最右：padding 四值右侧为 0，左侧 8px 只负责与虚线留缝。
    const labelRule = /\[data-supervisor-envelope-divider\] \.label \{([^}]*)\}/.exec(api.LAYER_CSS)
    assert.ok(labelRule)
    assert.deepEqual(/padding: ([^;]+);/.exec(labelRule[1])[1].trim().split(/\s+/), ['0', '0', '0', '8px'])
    assert.match(labelRule[1], /flex: 0 0 auto/)
    assert.match(labelRule[1], /white-space: nowrap/)
    // 零流高：外层 height:0 + .row 绝对定位居中；宿主包装 margin 归零（:has 规则）。
    assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \{[^}]*height: 0 !important/)
    assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\] \.row \{[^}]*position: absolute/)
    assert.match(api.LAYER_CSS, /div:has\(> \[data-slot="conversation\.chat\.node"\] > \[data-supervisor-envelope-divider\]\) \{[^}]*margin: 0 !important/)
  }
  // 状态色：check 用品牌色渐变 + 加粗，reminder 用 warn 色。
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\]\[data-status="check"\] \.label \{[^}]*brand-primary/)
  assert.match(api.LAYER_CSS, /\[data-supervisor-envelope-divider\]\[data-status="reminder"\] \.label \{[^}]*state-warn-primary/)
  // 一消息多票：chat 只出一条线（每消息一条），面板对票全收（2 张）。
  const def = chatDefs[0]
  const twoTickets = CHECK_TEXT([
    { index: 1, id: 'ck-21', child: 'child-3', title: '复核', wait: 30, attempt: 1 },
    { index: 2, id: 'ck-22', child: 'child-3', title: '补跑', wait: 12, attempt: 1 },
  ])
  const nodes = replayChatNodes(def, [userEvent(11, twoTickets, 'supervisor-callback')], { kind: 'session' })
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].kind, 'supervisor-receipt-divider')
  assert.equal(nodes[0].data.status, 'check')
  const panelReceipts = api.collectReceipts([userEvent(11, twoTickets, 'supervisor-callback')])
  assert.deepEqual(Array.from(panelReceipts.map(r => r.checkId)), ['ck-21', 'ck-22'])
  assert.deepEqual(Array.from(panelReceipts.map(r => r.status)), ['check', 'check'])
})


test('主管模式会话 Tab 注册，读配置走只读 HTTP 路由而非命令通道',async()=>{
  let plugin,tab,executed=0
  const calls=[],cells=[]
  const body={ok:true,state:{...live,models:[],hint:'来自只读路由'}}
  const fetch=async(url,init)=>{
    calls.push({url:String(url),method:init?.method})
    return {ok:true,json:async()=>body}
  }
  const React={createElement:(type,props,...children)=>({type,props,children}),useRef:current=>({current}),useState:value=>{const cell={value,set:next=>{cell.value=next}};cells.push(cell);return [cell.value,cell.set]},useEffect:fn=>fn()}
  vm.runInNewContext(source,{window:{__ModuleLoader__:{load(m){plugin=m.factory(()=>React)}}},fetch})
  const scope={slots:{inject:(key,fn)=>fn(),register:(opts,render)=>{tab={opts,render}}},locale:{register(){},bind:()=>k=>k},effect:fn=>fn(),remote:{commands:{execute:async()=>{executed+=1;return {ok:true,value:{result:{kind:'success',text:'{"models":[]}'}}}}}}}
  plugin.apply({inject(keys,fn){if(keys.includes('remote.commands'))fn(scope)}})
  assert.equal(tab.opts.name,'conversation.view')
  const editor=tab.render({sessionId:'tab-test'})
  editor.type(editor.props)
  // 读配置只走插件自注册的只读路由：恰好 1 次 fetch，命令通道一次都不碰。
  assert.equal(calls.length,1)
  assert.equal(calls[0].method,'GET')
  assert.match(calls[0].url,/^\/supervisor-mode\/state\?session=tab-test$/)
  assert.equal(executed,0)
  await new Promise(resolve=>setTimeout(resolve,0))
  // 返回值来自 fetch 的 JSON 响应体（body.state），而不是命令通道回包。
  assert.equal(cells[0].value,body.state)
})

test('economy 允许所有角色选择 Flash，切换预设保留人工选择', () => {
  const models=[{provider:'p',model:'deepseek-v4.1-flash',child:true},{provider:'p',model:'m4',child:true}]
  const cfg=api.routeTemplate('economy',models,k=>k)
  assert.equal(cfg.mode,'economy')
  const by=Object.fromEntries(cfg.routes.map(r=>[r.id,r]))
  for(const id of ['supervisor','development','review','diagnosis']) assert.equal(by[id].model,'deepseek-v4.1-flash',id)
  for(const id of ['research','testing','default']){
    assert.equal(by[id].model,'deepseek-v4.1-flash',id)
    assert.equal(by[id].max_tokens,200000,id)
    assert.equal(by[id].max_steps,16,id)
    assert.equal(by[id].max_minutes,10,id)
  }
  const only=api.routeTemplate('economy',[models[0]],k=>k)
  assert.equal(only.routes.find(r=>r.id==='review').model,'deepseek-v4.1-flash','单模型可用于复核')
  by.development.model='m4'
  const balanced=api.routeTemplate('balanced',models,k=>k,cfg)
  assert.equal(balanced.routes.find(r=>r.id==='development').model,'m4','balanced 预设不变')
  assert.equal(balanced.routes.find(r=>r.id==='supervisor').model,'deepseek-v4.1-flash','balanced 预设不变')
})

async function routeEditor(initial) {
  let plugin, tab, cursor, state=initial
  const cells=[], requests=[]
  const React={
    createElement:(type,props,...children)=>({type,props:props||{},children:children.flat()}),
    useRef(current){return cells[cursor++]??={current}},
    useState(value){const c=this.useRef(value);return [c.current,next=>{c.current=typeof next==='function'?next(c.current):next}]},
    useEffect(fn){const c=this.useRef(false);if(!c.current){c.current=true;fn()}},
  }
  const fetch=async()=>({ok:true,json:async()=>({ok:true,state})})
  vm.runInNewContext(source,{window:{__ModuleLoader__:{load(m){plugin=m.factory(()=>React)}}},fetch})
  const scope={slots:{inject:(key,fn)=>fn(),register:(opts,render)=>{tab=render}},locale:{register(){},bind:()=>k=>k},effect:fn=>fn(),remote:{commands:{execute:async(session,command)=>{
    const {config,action}=JSON.parse(command.slice('/supervisor-mode-panel '.length))
    requests.push({config,action})
    state={...state,config,savedModes:{...state.savedModes,[config.mode]:config}}
    return {ok:true,value:{result:{kind:'success',data:state}}}
  }}}}
  plugin.apply({inject(keys,fn){if(keys.includes('remote.commands'))fn(scope)}})
  const editor=tab({sessionId:'tab-test'})
  const render=()=>{cursor=0;return editor.type(editor.props)}
  render();await new Promise(resolve=>setTimeout(resolve,0))
  function nodes(root=render()){return root?.children?[root,...root.children.flatMap(n=>n?nodes(n):[])]:[]}
  return {
    mode:()=>nodes().find(n=>n.props['aria-pressed'])?.props.key,
    choose:key=>nodes().find(n=>n.type==='button'&&n.props.key===key).props.onClick(),
    model:()=>nodes().filter(n=>n.type==='select'&&!n.props['data-bulk'])[1].props,
    nodes,requests,state:()=>state,
    async save(){const buttons=nodes().filter(n=>n.type==='button');await buttons.find(n=>['save','保存草稿','Save draft'].includes(n.children[0])).props.onClick();return requests.at(-1).config},
  }
}
for(const mode of ['economy','balanced','engineering'])test(`主管模式 ${mode} 替换模型后保存并切换自定义`,async()=>{
  const models=['m4','flash','other'].map(model=>({provider:'p',model,efforts:[]}))
  const page=await routeEditor({...live,models,config:api.routeTemplate(mode,models,k=>k)})
  const next=page.model().value==='m4'?'flash':'m4'
  page.model().onChange({target:{value:next}})
  assert.equal(page.mode(),mode)
  const saved=await page.save()
  assert.equal(saved.mode,mode)
  assert.equal(saved.routes[0].model,next)
  page.choose('custom');assert.equal(page.mode(),'custom')
  page.model().onChange({target:{value:'other'}})
  assert.equal((await page.save()).mode,'custom')
  page.choose(mode);assert.equal(page.model().value,next)
  page.choose('custom');assert.equal(page.model().value,'other')
})


test('面板命令不产生聊天卡片或回执，手动命令维持原样',()=>{
  const def=harness().chatDefs[0]
  const event={type:'command/run',data:{name:'supervisor-mode-panel',commandId:'cmd-1'}}
  const match=def.match(event)
  assert.equal(match.exclusive,true)
  const state=def.start({}, {...match,event})
  assert.equal(def.buildViewNode({state}),null)
  assert.equal(api.readReceipt(event),null)
  assert.equal(def.match({...event,data:{name:'supervisor-mode'}}),null)
  assert.equal(def.match({...event,data:{name:'other'}}),null)
})
for(const mode of ['economy','balanced','engineering'])test(`批量修改 ${mode} 后逐行调整，保存、恢复、重开互相隔离`,async()=>{
  const models=['p','q'].map(provider=>({provider,model:'same',efforts:[]}))
  const config=api.routeTemplate(mode,models,k=>k)
  config.routes.push({...config.routes[1],id:'extra',enabled:false,reasoning_effort:'high'})
  const page=await routeEditor({...live,models,config})
  const bulk=k=>page.nodes().find(n=>n.props['data-bulk']===k)
  const button=k=>page.nodes().find(n=>n.type==='button'&&n.children[0]===k).props
  const set=(n,value)=>n.props.onChange({target:{value}})
  const numbers=()=>page.nodes().filter(n=>n.props.type==='number'&&!n.props['data-bulk'])
  set(bulk('model'),JSON.stringify(['q','same']));button('applyModel').onClick()
  set(bulk('max_tokens'),'900');set(bulk('max_steps'),'7');set(bulk('max_minutes'),'0')
  assert.equal(button('applyBudget').disabled,true)
  set(bulk('max_minutes'),'4');button('applyBudget').onClick()
  set(numbers()[1],'11')
  assert.equal(page.requests.length,0)
  const saved=await page.save()
  assert.equal(saved.routes[0].provider,'p');assert.equal(saved.routes[0].max_tokens,config.routes[0].max_tokens)
  for(const r of saved.routes.slice(1)){
    assert.deepEqual([r.provider,r.model,r.reasoning_effort,r.max_tokens,r.max_steps,r.max_minutes],['q','same','',900,r.id==='research'?11:7,4])
  }
  assert.equal(saved.routes.at(-1).enabled,false)
  set(numbers()[1],'22');button('reset').onClick();assert.equal(numbers()[1].props.value,11)
  page.choose(mode==='balanced'?'engineering':'balanced');assert.notEqual(numbers()[1].props.value,11)
  page.choose(mode);assert.equal(numbers()[1].props.value,11)
  const reopened=await routeEditor({...page.state(),config})
  assert.equal(reopened.nodes().filter(n=>n.props.type==='number'&&!n.props['data-bulk'])[1].props.value,11)
})
