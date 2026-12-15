// dsh-supervisor 单包契约测试（客户端经典脚本，不渲染 React，只验注册与判定）。
// 覆盖：notify 回执 source.kind、模块 id/ENTRY_ID、exclusive chat 定义、
// 检查单/提醒 claim 并建分割线节点、终态/非终态、session 级 list 槽注入。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeUserMessage } from '../src/notify.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLIENT = path.join(root, 'lib', 'client.js')

test('notify 回执 source.kind 为 supervisor-callback', () => {
  assert.equal(makeUserMessage('x').source.kind, 'supervisor-callback')
})

test('信封 client：模块 id、exclusive chat 定义、检查单/提醒同为分割线、槽注入', async () => {
  const source = readFileSync(CLIENT, 'utf8')
  for (const [index, lineText] of source.split('\n').entries()) {
    assert.doesNotMatch(lineText, /^\s*(import\s|export\s)/, `lib/client.js 必须是经典脚本（第 ${index + 1} 行）`)
  }

  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  const styleTags = []
  globalThis.document = {
    head: { querySelector: () => null, appendChild(node) { styleTags.push(node) } },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, remove() {} }),
  }
  const stubReact = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const stubDom = { createPortal: (node) => node }

  await import(pathToFileURL(CLIENT).href + '?t=' + Date.now())
  assert.equal(loaded.id, '@local/dsh-supervisor')
  const plugin = loaded.factory((spec) => (spec === 'react' ? stubReact : stubDom))

  const events = []
  const injections = []
  const registrations = []
  const effects = []
  const ctx = {
    inject(_deps, fn) { fn(ctx) },
    effect(fn) { effects.push(fn); return () => {} },
    sessions: {},
    slots: {
      inject(key, factory) { injections.push({ key, factory }); factory() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    uiConversation: {
      events: { register(def) { events.push(def); return () => {} } },
      views: { register(def) { events.push(def); return () => {} } },
      binding: () => ({ target: () => null }),
    },
  }
  plugin.apply(ctx)
  for (const fn of effects) fn()

  // 1) 槽：session 级 list 槽 + portal 容器 pointer-events: none。
  assert.ok(injections.some(i => i.key === 'conversation.session.header.utilities'))
  const entry = registrations.find(r => r.options.id === 'supervisor-envelope')
  assert.ok(entry, 'ENTRY_ID 与模块 ID 不同：入口 id 必须仍是 supervisor-envelope')
  assert.deepEqual(entry.options.inject('sess-1'), { envelopeSessionId: 'sess-1' })
  assert.match(styleTags[0].textContent, /pointer-events: none;/)
  assert.match(styleTags[0].textContent, /position: fixed;/)

  // 2) chat 定义：exclusive claim；普通回执与检查单/提醒都产出一条 divider 节点。
  const chat = events.find(def => def.target === 'chat')
  assert.ok(chat, '必须注册 target:chat 定义')
  assert.equal(chat.buildViewNode({}), null, '无 state 时返回 null')
  const hit = chat.match({ type: 'user/message', seq: 7, data: makeUserMessage('<supervisor-callback>\n状态：done') })
  assert.deepEqual(hit, { id: hit.id, role: 'start', exclusive: true })
  const doneCtx = { key: 'k1', id: hit.id, state: chat.start({}, { event: { type: 'user/message', seq: 7, data: makeUserMessage('<supervisor-callback>\n状态：done') } }), matches: [] }
  assert.equal(chat.buildViewNode(doneCtx).data.status, 'done')

  const checkText = ['<supervisor-check>', '你有 1 张到期检查单。', '- 检查单 ID：ck-1', '</supervisor-check>'].join('\n')
  const checkHit = chat.match({ type: 'user/message', seq: 8, data: makeUserMessage(checkText) })
  assert.equal(checkHit.exclusive, true)
  const checkCtx = { key: 'k2', id: checkHit.id, state: chat.start({}, { event: { type: 'user/message', seq: 8, data: makeUserMessage(checkText) } }), matches: [] }
  const checkNode = chat.buildViewNode(checkCtx)
  assert.equal(checkNode.kind, 'supervisor-receipt-divider', '检查单同样创建 divider 节点')
  assert.equal(checkNode.visibility, 'visible')
  assert.equal(checkNode.data.status, 'check', 'data-status 保留 check 供状态色命中')
  const reminderText = ['<supervisor-reminder>', '以下检查单仍未回报（第 3 次提醒）：', '- ck-1 · 下属 child-1', '</supervisor-reminder>'].join('\n')
  const reminderHit = chat.match({ type: 'user/message', seq: 9, data: makeUserMessage(reminderText) })
  assert.equal(reminderHit.exclusive, true)
  const reminderCtx = { key: 'k3', id: reminderHit.id, state: chat.start({}, { event: { type: 'user/message', seq: 9, data: makeUserMessage(reminderText) } }), matches: [] }
  const reminderNode = chat.buildViewNode(reminderCtx)
  assert.equal(reminderNode.kind, 'supervisor-receipt-divider', '超时提醒同样创建 divider 节点')
  assert.equal(reminderNode.data.status, 'reminder')

  // 3) 双重判定：kind 命中 / 标签命中 / 两者都不命中。
  const byKind = chat.match({ type: 'user/message', seq: 10, data: { id: 'a', source: { kind: 'supervisor-callback' }, content: [{ type: 'text', text: '无标签' }] } })
  assert.ok(byKind && byKind.exclusive === true, 'source.kind 命中')
  const byTag = chat.match({ type: 'user/message', seq: 11, data: { id: 'b', source: { kind: 'user' }, content: [{ type: 'text', text: '<supervisor-callback>\n状态：running' }] } })
  assert.ok(byTag && byTag.exclusive === true, '文本标签命中')
  assert.equal(chat.match({ type: 'user/message', seq: 12, data: { id: 'c', source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息' }] } }), null)

  // 4) 终态集合与原时序常量保留；淡出改为「3 秒准点开始」（HOLD = 3000 - ENTER）。
  assert.match(source, /TERMINAL_STATUSES = \['done', 'failed', 'blocked', 'need-approval', 'aborted'\]/)
  assert.match(source, /ENTER_MS = 180/)
  assert.match(source, /FADE_START_MS = 3000/)
  assert.match(source, /HOLD_MS = FADE_START_MS - ENTER_MS/)
  assert.match(source, /EXIT_MS = 240/)
  assert.match(source, /TOAST_TTL_MS = ENTER_MS \+ HOLD_MS \+ EXIT_MS \+ 200/)
  assert.match(source, /createPortal\(/)
})
