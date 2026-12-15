// 全局记忆写入策略契约测试（纯函数，不触碰任何磁盘路径）。
// 覆盖：未带 confirm_global 被拒、访问器不可用时 fail-closed、显式请求放行、否定表达被拒、
// latestUserText / extractText / sessionEvents 的取值语义。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GLOBAL_REQUEST_PATTERN,
  GLOBAL_NEGATION_PATTERN,
  extractText,
  sessionEvents,
  latestUserText,
  assertGlobalAllowed,
  assertGlobalScope,
} from '../src/memory-policy.mjs'

function userEvent(text, kind = 'user') {
  return { type: 'user/message', data: { source: { kind }, content: text } }
}

function sessionWith(events, key = 'snapshotEvents') {
  return { [key]: () => events }
}

test('scope=global 未带 confirm_global 被拒（即使当前请求明确要求写入全局）', () => {
  const session = sessionWith([userEvent('请把这条记入全局记忆')])
  assert.throws(() => assertGlobalScope(session, { scope: 'global' }), /requires confirm_global=true/)
  assert.throws(() => assertGlobalScope(session, { scope: 'global', confirm_global: false }), /requires confirm_global=true/)
  assert.throws(() => assertGlobalScope(session, { scope: 'global', confirm_global: 'true' }), /requires confirm_global=true/)
  // 非 global scope 不受影响
  assert.doesNotThrow(() => assertGlobalScope(session, { scope: 'session' }))
  assert.doesNotThrow(() => assertGlobalScope(session, {}))
})

test('访问器不可用时 global 写入被拒（fail-closed）', () => {
  for (const session of [
    null,
    undefined,
    {},
    { events: 123 },
    { snapshotEvents: () => { throw new Error('accessor down') } },
    { snapshotEvents: () => 'not-an-array' },
    { events: [] },
    { events: [{ type: 'assistant/message', data: { source: { kind: 'user' }, content: '记入全局记忆' } }] },
    { events: [userEvent('', 'user')] },
    { events: [userEvent('记入全局记忆', 'supervisor-callback')] },
  ]) {
    assert.throws(() => assertGlobalAllowed(session), /global memory requires the user to explicitly say/)
    assert.throws(
      () => assertGlobalScope(session, { scope: 'global', confirm_global: true }),
      /global memory requires the user to explicitly say/,
    )
  }
})

test('当前请求明确要求写入全局记忆时放行；否定表达仍被拒', () => {
  for (const text of ['请把这条记入全局记忆', 'save this to global memory please', '写入全局：偏好中文', 'remember this globally']) {
    const session = sessionWith([userEvent(text)])
    assert.doesNotThrow(() => assertGlobalAllowed(session))
    assert.doesNotThrow(() => assertGlobalScope(session, { scope: 'global', confirm_global: true }))
  }
  for (const text of ['不要记入全局记忆，只记在本次会话', '别写入全局记忆', 'do not save to global memory']) {
    const session = sessionWith([userEvent(text)])
    assert.throws(() => assertGlobalAllowed(session), /global memory requires the user to explicitly say/)
  }
})

test('globalRequiresExplicitRequest=false 时不再校验用户请求', () => {
  const session = sessionWith([userEvent('随便记一下')])
  assert.doesNotThrow(() => assertGlobalAllowed(session, { globalRequiresExplicitRequest: false }))
  // 但 confirm_global 仍然是硬门槛
  assert.throws(
    () => assertGlobalScope(session, { scope: 'global' }, { globalRequiresExplicitRequest: false }),
    /requires confirm_global=true/,
  )
})

test('latestUserText 取最后一条 source.kind=user 的文本，忽略其它 kind 与非用户事件', () => {
  const events = [
    userEvent('最早的用户消息'),
    { type: 'user/message', data: { source: { kind: 'supervisor-callback' }, content: '记入全局记忆' } },
    { type: 'tool/result', data: { source: { kind: 'user' }, content: '记入全局记忆' } },
    userEvent('最新的用户消息'),
  ]
  assert.equal(latestUserText(sessionWith(events)), '最新的用户消息')
  assert.equal(latestUserText(sessionWith([events[1]])), '')
  assert.equal(latestUserText(sessionWith([])), '')
  assert.equal(latestUserText(null), '')
})

test('extractText 支持字符串 content、text block 数组与异常形态', () => {
  assert.equal(extractText({ content: 'plain' }), 'plain')
  assert.equal(
    extractText({
      content: [
        { type: 'text', text: '第一段' },
        { type: 'image', url: 'x' },
        { type: 'text', text: '第二段' },
        null,
      ],
    }),
    '第一段\n第二段',
  )
  assert.equal(extractText({ content: [{ type: 'image' }] }), '')
  assert.equal(extractText({ content: 42 }), '')
  assert.equal(extractText(null), '')
})

test('sessionEvents 依次尝试 snapshotEvents / ownEvents / events，函数与数组都接受', () => {
  const viaArray = [{ type: 'user/message' }]
  assert.equal(sessionEvents({ snapshotEvents: viaArray }), viaArray)
  assert.equal(sessionEvents({ ownEvents: () => viaArray }), viaArray)
  assert.equal(sessionEvents({ events: viaArray }), viaArray)
  // 前面的访问器不可用时继续尝试下一个
  assert.equal(sessionEvents({ snapshotEvents: () => { throw new Error('x') }, ownEvents: viaArray }), viaArray)
  // 优先级：snapshotEvents 先于 ownEvents
  const other = [{ type: 'other' }]
  assert.equal(sessionEvents({ snapshotEvents: viaArray, ownEvents: other }), viaArray)
  assert.deepEqual(sessionEvents({}), [])
})

test('正则：请求与否定模式覆盖中英文表达', () => {
  for (const text of ['记入全局', '全局长期记忆', 'global memory', 'save it GLOBALLY']) {
    assert.equal(GLOBAL_REQUEST_PATTERN.test(text), true, text)
  }
  for (const text of ['记一下就好', 'session memory only', '']) {
    assert.equal(GLOBAL_REQUEST_PATTERN.test(text), false, text)
  }
  for (const text of ['不要全局记忆', 'never write global memory', '不需要全局记忆']) {
    assert.equal(GLOBAL_NEGATION_PATTERN.test(text), true, text)
  }
  assert.equal(GLOBAL_NEGATION_PATTERN.test('请记入全局记忆'), false)
})
