// dsh-supervisor-envelope 的静态契约测试（不渲染 React，只验注册与判定）。
// 覆盖：notify 回执 source.kind、exclusive chat 定义 + buildViewNode → null、
// 双重判定、终态/非终态、session 级 list 槽注入。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { makeUserMessage } from '../src/notify.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CLIENT = path.join(root, '..', 'dsh-supervisor-envelope', 'lib', 'client.js')

test('notify 回执 source.kind 为 supervisor-callback', () => {
  assert.equal(makeUserMessage('x').source.kind, 'supervisor-callback')
})

test('信封 client：exclusive chat 定义、双重判定、终态集合、槽注入', async () => {
  const source = readFileSync(CLIENT, 'utf8')
  for (const [index, lineText] of source.split('\n').entries()) {
    assert.doesNotMatch(lineText, /^\s*(import\s|export\s)/, `lib/client.js 必须是经典脚本（第 ${index + 1} 行）`)
  }

  let loaded = null
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  const styleTags = []
  globalThis.document = {
    head: { appendChild(node) { styleTags.push(node) } },
    querySelector: () => null,
    createElement: () => ({ dataset: {}, remove() {} }),
  }
  const stubReact = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const stubDom = { createPortal: (node) => node }

  await import(pathToFileURL(CLIENT).href + '?t=' + Date.now())
  assert.equal(loaded.id, 'dsh-supervisor-envelope')
  const plugin = loaded.factory((spec) => (spec === 'react' ? stubReact : stubDom))

  const events = []
  const views = []
  const injections = []
  const registrations = []
  const effects = []
  const ctx = {
    inject(_deps, fn) { fn(ctx) },
    effect(fn) { effects.push(fn); return () => {} },
    slots: {
      inject(key, factory) { injections.push({ key, factory }); factory() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    uiConversation: {
      events: { register(def) { events.push(def); return () => {} } },
      views: { register(def) { views.push(def); return () => {} } },
      binding: () => ({ target: () => null }),
    },
  }
  plugin.apply(ctx)
  for (const fn of effects) fn()

  // 1) 槽：session 级 list 槽 + portal 容器 pointer-events: none。
  assert.equal(injections[0].key, 'conversation.session.header.utilities')
  assert.equal(registrations[0].options.id, 'supervisor-envelope') // ENTRY_ID 与模块 ID 不同
  assert.deepEqual(registrations[0].options.inject('sess-1'), { envelopeSessionId: 'sess-1' })
  assert.match(styleTags[0].textContent, /pointer-events: none;/)
  assert.match(styleTags[0].textContent, /position: fixed;/)

  // 2) chat 定义：exclusive + buildViewNode → null。
  const chat = events.find(def => def.target === 'chat')
  assert.ok(chat, '必须注册 target:chat 定义')
  assert.equal(chat.buildViewNode({}), null, 'buildViewNode 必须返回 null')
  const hit = chat.match({ type: 'user/message', seq: 7, data: makeUserMessage('<supervisor-callback>\n状态：done') })
  assert.deepEqual(hit, { id: hit.id, role: 'start', exclusive: true })

  // 3) 双重判定：kind 命中 / 标签命中 / 两者都不命中。
  const byKind = chat.match({ type: 'user/message', seq: 8, data: { id: 'a', source: { kind: 'supervisor-callback' }, content: [{ type: 'text', text: '无标签' }] } })
  assert.ok(byKind && byKind.exclusive === true, 'source.kind 命中')
  const byTag = chat.match({ type: 'user/message', seq: 9, data: { id: 'b', source: { kind: 'user' }, content: [{ type: 'text', text: '<supervisor-callback>\n状态：running' }] } })
  assert.ok(byTag && byTag.exclusive === true, '文本标签命中')
  assert.equal(chat.match({ type: 'user/message', seq: 10, data: { id: 'c', source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息' }] } }), null)

  // 4) 终态判定：done 弹，running 只计数。
  const view = events.find(def => def.target === 'supervisor-envelope')
  const done = view.start({}, { event: { type: 'user/message', seq: 11, data: makeUserMessage('<supervisor-callback>\n状态：done / stop') } })
  const running = view.start({}, { event: { type: 'user/message', seq: 12, data: makeUserMessage('<supervisor-callback>\n状态：running') } })
  assert.equal(done.status, 'done')
  assert.equal(running.status, 'running')
  assert.match(source, /TERMINAL_STATUSES = \['done', 'failed', 'blocked', 'need-approval', 'aborted'\]/)
  assert.equal(view.buildViewNode({ state: undefined, matches: [] }), null)
  assert.equal(view.buildViewNode({ key: 'k', id: 'i', state: done, matches: [] }).data.status, 'done')

  // 5) 时序常量。
  assert.match(source, /ENTER_MS = 180/)
  assert.match(source, /HOLD_MS = 4000/)
  assert.match(source, /EXIT_MS = 240/)
  assert.match(source, /createPortal\(/)
})
