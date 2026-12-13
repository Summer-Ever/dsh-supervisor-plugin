/**
 * dsh-supervisor-ui · 功能校验（无浏览器）。
 *
 * 标题栏“主管”入口已按用户要求移除，本插件不再注册任何 slot 入口。
 * 用 stub 的 window.__ModuleLoader__ **真实执行** lib/client.js，断言：
 *   1. lib/supervisor-session.js 的回执解析与退化识别（权威来源，envelope 同源拷贝）；
 *   2. apply 不向 slots 注册/注入任何入口，也不读取 sessions 或触碰其他插件 DOM；
 *   3. 生成产物与 template + supervisor-session.js 逐字一致。
 *
 * 运行：node scripts/verify-client.mjs   （全部通过时 exit 0）
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

let failures = 0
let passes = 0
function check(label, condition, detail = '') {
  if (condition) {
    passes += 1
    console.log('  ok   ' + label)
  } else {
    failures += 1
    console.log('  FAIL ' + label + (detail === '' ? '' : ' — ' + detail))
  }
}
function section(title) {
  console.log('\n== ' + title + ' ==')
}

/* ------------------------------------------------------------------ */
/* 1. lib/supervisor-session.js（纯片段，new Function 求值）            */
/* ------------------------------------------------------------------ */

const moduleSource = read('lib/supervisor-session.js')
const clientSource = read('lib/client.js')

section('supervisor-session.js · 回执解析与退化识别')
const mod = new Function(
  moduleSource
  + '\nreturn { SUPERVISOR_DETECTION, RECEIPT_TAGS, collectReceipts, detectSupervisorSession,'
  + ' panelModel, formatReceipt, parseReceipt, isReceiptEvent }',
)()

check('SUPERVISOR_DETECTION.mode === "degraded"', mod.SUPERVISOR_DETECTION.mode === 'degraded')
check(
  'SUPERVISOR_DETECTION.reason 写明客户端读不到宿主标记',
  typeof mod.SUPERVISOR_DETECTION.reason === 'string'
  && mod.SUPERVISOR_DETECTION.reason.includes('registry.json'),
)

const CALLBACK_TEXT = [
  '<supervisor-callback>',
  '下属会话：child-1（worker）',
  '状态：done',
  '任务：实现入口按钮',
  '## 结果摘要',
  '入口已注册，面板可展开。',
  '</supervisor-callback>',
].join('\n')

const EVICTION_TEXT = [
  '<supervisor-eviction>',
  '下属会话：child-2',
  '原因：容量回收',
  '## 说明',
  '该子代理已被插件回收。',
  '</supervisor-eviction>',
].join('\n')

function userEvent(seq, text, kind) {
  const data = { id: 'm' + seq, role: 'user', content: [{ type: 'text', text }] }
  if (kind !== undefined) data.source = { kind }
  return { type: 'event', event: { type: 'user/message', seq, time: 1700000000000 + seq, data } }
}

const windowEntries = [
  userEvent(1, '普通用户提问，不应被当成回执', 'user'),
  userEvent(2, CALLBACK_TEXT, 'supervisor-callback'),
  { type: 'transient', event: { type: 'assistant/live-chunk', seq: 3, time: 1, data: {} } },
  userEvent(4, EVICTION_TEXT),
  userEvent(5, '只有 source.kind 没有标签', 'supervisor-callback'),
]

const receipts = mod.collectReceipts(windowEntries)
check('识别到 3 条回执（跳过普通消息与 transient）', receipts.length === 3, 'got ' + receipts.length)
check('回执 1：kind=callback', receipts[0]?.kind === 'callback')
check('回执 1：childId=child-1', receipts[0]?.childId === 'child-1', String(receipts[0]?.childId))
check('回执 1：name=worker', receipts[0]?.name === 'worker', String(receipts[0]?.name))
check('回执 1：status=done', receipts[0]?.status === 'done', String(receipts[0]?.status))
check('回执 1：task=实现入口按钮', receipts[0]?.task === '实现入口按钮', String(receipts[0]?.task))
check('回执 1：summary=入口已注册，面板可展开。', receipts[0]?.summary === '入口已注册，面板可展开。', String(receipts[0]?.summary))
check('回执 1：seq=2', receipts[0]?.seq === 2)
check('回执 2：kind=eviction（仅靠文本标签命中）', receipts[1]?.kind === 'eviction')
check('回执 2：reason=容量回收', receipts[1]?.reason === '容量回收', String(receipts[1]?.reason))
check('回执 2：childId=child-2', receipts[1]?.childId === 'child-2', String(receipts[1]?.childId))
check('回执 3：source.kind 命中但无标签 → 仍记一条', receipts[2]?.tag === 'supervisor-callback' && receipts[2]?.childId === '')
check('detectSupervisorSession(有回执) === true', mod.detectSupervisorSession(receipts) === true)
check('detectSupervisorSession(空) === null（永不返回 false）', mod.detectSupervisorSession([]) === null)
check('collectReceipts(非数组) === []', mod.collectReceipts(undefined).length === 0)

const emptyModel = mod.panelModel('sess-x', [], '')
const emptyText = emptyModel.lines.map((line) => line.text).join('\n')
check('空态面板写明「未识别主管会话（退化模式）」', emptyText.includes('未识别主管会话（退化模式）'))
check('空态面板写明「本会话未识别到回执（空态）」', emptyText.includes('本会话未识别到回执（空态）'))
check('空态面板写明退化原因', emptyText.includes(mod.SUPERVISOR_DETECTION.reason))
check('空态面板显示 sessionId', emptyText.includes('当前 sessionId：sess-x'))
check('空态 detection === null', emptyModel.detection === null)

const fullModel = mod.panelModel('sess-x', receipts, '')
const fullText = fullModel.lines.map((line) => line.text).join('\n')
check('有回执面板写明「已识别为主管会话（事件启发式）」', fullText.includes('已识别为主管会话（事件启发式）'))
check('有回执面板列出条数', fullText.includes('本会话识别到 3 条回执'))
check('有回执面板列出回执正文', fullText.includes('入口已注册，面板可展开。'))
check('formatReceipt 输出「回执 · done」', mod.formatReceipt(receipts[0]).startsWith('回执 · done'))
check('formatReceipt 输出「回收 · 容量回收」', mod.formatReceipt(receipts[1]).startsWith('回收 · 容量回收'))

section('lib/client.js · 生成产物一致性')
check('client.js 内联了 supervisor-session.js 全文', clientSource.includes(moduleSource.trimEnd()))
check('client.js 不含 import 语句', !/^\s*import\s/m.test(clientSource))
check('client.js 不含 export 语句', !/^\s*export\s/m.test(clientSource))
const clientCode = clientSource
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '')
check('client.js 不含 @@SUPERVISOR_SESSION@@ 标记', !clientCode.includes('@@SUPERVISOR_SESSION@@'))
check('client.js 走 window.__ModuleLoader__.load', clientSource.includes('window.__ModuleLoader__.load'))

/* ------------------------------------------------------------------ */
/* 2. 入口移除：apply 不注册任何 slot，不触碰其他插件按钮                */
/* ------------------------------------------------------------------ */

section('lib/client.js · 标题栏入口已移除')
let factory
new Function('window', clientSource)({ __ModuleLoader__: { load(m) { factory = m.factory } } })
check('工厂可加载', typeof factory === 'function')
const plugin = factory(() => { throw new Error('client 不应再 require 任何模块') })
check('模块名保持 dsh-supervisor-ui', plugin.name === 'dsh-supervisor-ui')
const calls = []
plugin.apply({
  slots: {
    inject: (...args) => { calls.push(['inject', ...args]) },
    register: (...args) => { calls.push(['register', ...args]) },
  },
  sessions: { binding: (id) => { calls.push(['binding', id]); return null } },
})
check('apply 不向 slots 注册/注入任何入口，也不读取 sessions', calls.length === 0, JSON.stringify(calls.map(c => c[0])))
check('产物不含 supervisor-panel 入口注册', !clientCode.includes('supervisor-panel'))
check('产物不含 conversation.session.header.utilities 注册', !clientCode.includes('conversation.session.header.utilities'))
check('产物不查询/隐藏其他插件 DOM', !clientCode.includes('querySelector') && !clientCode.includes('style.display') && !clientCode.includes('visibility'))

test('原有解析、退化和生成产物断言', () => {
  assert.equal(failures, 0)
  assert.equal(clientSource, read('src/client.template.js').replace('//@@SUPERVISOR_SESSION@@', () => moduleSource.trimEnd()))
})
const rich = CALLBACK_TEXT.replace('</supervisor-callback>', '第二行\n## details\nA独有细节\n## 建议动作\n复查\n</supervisor-callback>')
test('分段解析，折叠仅两行，展开不截断', () => {
  const [item] = mod.collectReceipts([userEvent(1, rich)])
  assert.equal(item.details, 'A独有细节')
  assert.equal(item.action, '复查')
  assert.equal(item.summary, '入口已注册，面板可展开。\n第二行')
  assert.equal(mod.formatReceipt(item).split('\n').length, 2)
  assert.ok(!mod.formatReceipt(item).includes('独有细节'))
  assert.equal(item.raw, rich)
})

test('核心行内摘要仅取头部，详情和原文完整保留', () => {
  const details = '结果摘要：详情中的标签\n' + '字'.repeat(7000) + '尾'
  const raw = `<supervisor-callback>\n下属会话：one\n状态：done\n任务：A\n结果摘要：B\n## details\n${details}\n## 建议动作\n复查\n</supervisor-callback>`
  const [item] = mod.collectReceipts([userEvent(1, raw)])
  assert.equal(item.summary, 'B')
  assert.deepEqual(mod.formatReceipt(item).split('\n').slice(1), ['B'])
  assert.equal(item.details, details)
  assert.equal(item.action, '复查')
  assert.equal(item.raw, raw)
  const [missing] = mod.collectReceipts([userEvent(2, raw.replace('结果摘要：B\n', ''))])
  assert.equal(missing.summary, '')
})

test('按 sessionId 拒收错标事件（启发式隔离契约）', () => {
  const mine = mod.collectReceipts([userEvent(1, rich)], 'A')
  const foreign = mod.collectReceipts([{ ...userEvent(1, rich), sessionId: 'B' }], 'A')
  assert.equal(mine.length, 1)
  assert.equal(foreign.length, 0)
  assert.equal(mod.detectSupervisorSession(foreign), null)
})

console.log('\n' + passes + ' passed, ' + failures + ' failed')
if (failures > 0) process.exitCode = 1