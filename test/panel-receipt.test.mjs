import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// 抽取位置：lib/client.js 中 installModes 作用域内的纯函数段
// （function unwrapReply( … function Editor( 之前），含 unwrapReply / completeState /
//  diagnostic / reportText / fault / request / readState，仅依赖 scope / t / fetch，可在 vm 中直接跑。
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const routes = readFileSync(new URL('../src/routes.mjs', import.meta.url), 'utf8')
const slice = source.slice(source.indexOf('function unwrapReply('), source.indexOf('function Editor('))
assert.ok(slice.includes('async function request('), '抽取段必须包含 request')

const state = { models: [{ provider: 'p', model: 'm' }], enabled: true, registered: true, config: { mode: 'balanced' } }

function load({ result, fetchImpl } = {}) {
  const executed = []
  const fetchCalls = []
  const ctx = {
    scope: { remote: { commands: { execute: async (sid, line) => { executed.push(line); return { ok: true, value: { result } } } } } },
    t: key => ({ readbackUnavailable: 'WRITE_APPLIED_READBACK', refreshFailed: 'REFRESH_FAILED', error: 'ERR' })[key] ?? key,
    fetch: async url => { fetchCalls.push(url); return fetchImpl(url) },
  }
  const api = vm.runInNewContext(`(function(){${slice};return {unwrapReply,request,readState}})()`, ctx)
  return { ...api, executed, fetchCalls }
}
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, state }) })
const route404 = async () => ({ ok: false, status: 404, json: async () => null })

test('unwrapReply 只按 kind/text 判定，不读 result.data', () => {
  const { unwrapReply } = load({})
  // 宿主剥离 data 后回执只剩 kind（面板回执省略 text）→ 仍判为已生效。
  assert.deepEqual({ ...unwrapReply({ kind: 'success' }) }, { applied: true, text: '' })
  // 即使带着 data 也不再解析/依赖它。
  assert.deepEqual({ ...unwrapReply({ kind: 'success', data: { models: [] }, text: 'x' }) }, { applied: true, text: '' })
  assert.deepEqual({ ...unwrapReply({ kind: 'error', text: 'boom' }) }, { applied: false, text: 'boom' })
  assert.deepEqual({ ...unwrapReply(undefined) }, { applied: false, text: '' })
  assert.equal(source.includes('result?.data'), false)
})

test('面板成功回执（无 text 无 data）：命令只发一次，回读一次', async () => {
  const h = load({ result: { kind: 'success' }, fetchImpl: okFetch })
  assert.equal(await h.request('s1', 'save', { mode: 'balanced' }), state)
  assert.equal(h.executed.length, 1)
  assert.deepEqual(h.fetchCalls, ['/supervisor-mode/state?session=s1'])
})

test('路由 404（主进程未重启）：报「写入已生效、回读不可用」，不重发命令，不用刷新失败文案', async () => {
  const h = load({ result: { kind: 'success' }, fetchImpl: route404 })
  await assert.rejects(h.request('s1', 'enable', null), e => {
    assert.equal(e.writeApplied, true)
    assert.match(e.message, /WRITE_APPLIED_READBACK/)
    assert.doesNotMatch(e.message, /REFRESH_FAILED/)
    assert.match(e.message, /404/)
    assert.equal(e.issues[0].code, 'WRITE_APPLIED_READBACK_UNAVAILABLE')
    assert.equal(e.issues[0].status, 404)
    return true
  })
  assert.equal(h.executed.length, 1, '命令不得因回读失败而重发')
  assert.equal(h.fetchCalls.length, 1, '不得反复回读')
})

test('写入失败（kind=error）：不回读、不得标记 writeApplied', async () => {
  const h = load({ result: { kind: 'error', text: '保存失败 [SV save.persist ROUTE_FAILED a > b]' }, fetchImpl: okFetch })
  await assert.rejects(h.request('s1', 'save', null), e => {
    assert.equal(e.writeApplied, undefined)
    assert.match(e.message, /保存失败/)
    assert.equal(e.issues[0].code, 'COMMAND_FAILED')
    return true
  })
  assert.equal(h.executed.length, 1)
  assert.equal(h.fetchCalls.length, 0)
})

test('routes.mjs 面板成功回执带一句单行摘要（不再省略 text）', () => {
  const panel = routes.slice(routes.indexOf('const panelHandler='), routes.indexOf("name:'supervisor-mode-panel'"))
  // 失败回执原样返回；成功回执用 panelReplyText 生成的一句摘要覆盖 text（宿主会渲染 command 行）。
  assert.ok(panel.includes("if(reply?.kind!=='success')return reply"), '失败回执必须原样返回')
  assert.ok(panel.includes('return {...reply,text:panelReplyText(reply.text)}'), '成功回执必须带摘要文字')
  // 旧的「省略 text」写法已彻底移除，也不得再回退成空字符串。
  assert.equal(panel.includes('const {text:_omitted,...rest}=reply'), false)
  assert.equal(panel.includes("text:''"), false)

  // 直接跑真实 panelReplyText 实现，锁定摘要规则：首个非空行、压成单行、≤60 字截断、空值兜底。
  const fnSrc = routes.slice(routes.indexOf('export function panelReplyText(text) {'), routes.indexOf('export function installMode('))
  assert.ok(fnSrc.includes('function panelReplyText(text)'), '必须能在 src/routes.mjs 中定位到 panelReplyText')
  const panelReplyText = vm.runInNewContext(`(function(){${fnSrc.replace('export function', 'function')};return panelReplyText})()`)
  assert.equal(panelReplyText('  \n 第一行摘要 \n第二行细节'), '第一行摘要')
  assert.equal(panelReplyText(''), '主管模式')
  assert.equal(panelReplyText(undefined), '主管模式')
  assert.equal(panelReplyText('x'.repeat(80)), 'x'.repeat(59) + '…')
})

// ---- 合并投递（src/inbox.mjs:28 多条 short 用 \n 拼成一条消息）的逐块解析 ----
const parseSlice = source.slice(source.indexOf('const RECEIPT_TAGS'), source.indexOf('function detectSupervisorSession('))
assert.ok(parseSlice.includes('function parseReceipts('), '抽取段必须包含 parseReceipts')

function loadParser() {
  return vm.runInNewContext(`(function(){${parseSlice};return {parseReceipts,parseReceipt}})()`, { SUMMARY_LIMIT: 200 })
}
const block = (childId, status, summary) => [
  '<supervisor-callback>',
  `下属会话：${childId}`,
  `状态：${status}`,
  `结果摘要：${summary}`,
  '</supervisor-callback>',
].join('\n')

test('单块回执：行为不变（一条回执、raw 为整条消息、无 instance）', () => {
  const { parseReceipts } = loadParser()
  const text = block('child-a', 'done', 'A 完成')
  const receipts = parseReceipts(text, 'supervisor-callback')
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].childId, 'child-a')
  assert.equal(receipts[0].status, 'done')
  assert.equal(receipts[0].summary, 'A 完成')
  assert.equal(receipts[0].raw, text)
  assert.equal(receipts[0].instance, undefined)
})

test('两块合并回执：逐块解析、全部产出，各自 childId/状态/摘要', () => {
  const { parseReceipts } = loadParser()
  const text = [block('child-a', 'done', 'A 完成'), block('child-b', 'failed', 'B 失败')].join('\n')
  const receipts = parseReceipts(text, 'supervisor-callback')
  assert.equal(receipts.length, 2)
  // vm 上下文里的数组来自另一个 realm，deepStrictEqual 会因原型不同而失败；用 Array.from 换回本 realm。
  assert.deepEqual(Array.from(receipts, r => r.childId), ['child-a', 'child-b'])
  assert.deepEqual(Array.from(receipts, r => r.status), ['done', 'failed'])
  assert.deepEqual(Array.from(receipts, r => r.summary), ['A 完成', 'B 失败'])
  assert.deepEqual(Array.from(receipts, r => r.instance), [0, 1])
  assert.equal(receipts[0].raw, text)
})

test('块内字段缺失：容错，不抛错，缺字段为空串；无标签文本返回空数组', () => {
  const { parseReceipts } = loadParser()
  const text = ['<supervisor-callback>', '</supervisor-callback>', block('child-b', 'done', 'B 完成')].join('\n')
  const receipts = parseReceipts(text, 'supervisor-callback')
  assert.equal(receipts.length, 2)
  assert.equal(receipts[0].childId, '')
  assert.equal(receipts[0].status, '')
  assert.equal(receipts[0].summary, '')
  assert.equal(receipts[1].childId, 'child-b')
  assert.equal(parseReceipts('没有标签的普通文本', 'supervisor-callback').length, 0)
})
