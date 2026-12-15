// 单元测试：删除 catalog 后重排 seq + 重映射 headerSeq/sourceEventSeqs + 不变量校验。
// 不接触真实会话日志。
import test from 'node:test'
import assert from 'node:assert/strict'
import { planRewrite, assertLogInvariants } from '../lib/session-purge.mjs'

const HEADER = JSON.stringify({
  type: 'session', version: 4, id: 'session-renumber-fixture', createdAt: 1,
  cwd: 'C:\\tmp', isSeeded: false, delegationDepth: 0,
})

function event(seq, type, data = {}) {
  return JSON.stringify({ type, seq, time: 1000 + seq, data })
}

/** 去掉 seq 与两处引用后的结构，便于比较“除这些字段外深度相等”。 */
function normalized(line) {
  const parsed = JSON.parse(line)
  const strip = node => {
    if (!node || typeof node !== 'object') return
    delete node.seq
    delete node.headerSeq
    delete node.sourceEventSeqs
    for (const value of Object.values(node)) strip(value)
  }
  strip(parsed)
  return parsed
}

function buildFixture() {
  const lines = [HEADER]
  for (let seq = 0; seq < 40; seq++) {
    let type = 'turn/event'
    let data = { index: seq, seq: 900 + seq } // data.seq 不是引用，不能被改
    if (seq === 5) { type = 'subagent/catalog'; data = { childId: 'drop-a', name: 'A' } }
    if (seq === 20) { type = 'subagent/catalog'; data = { childId: 'drop-b', name: 'B' } }
    if (seq === 10) { type = 'developer/message'; data = { headerSeq: 9, text: 'h1' } }
    if (seq === 25) { type = 'developer/message'; data = { headerSeq: 7, text: 'h2', nested: { headerSeq: 24 } } }
    if (seq === 30) { type = 'developer/message'; data = { headerSeq: 12, text: 'h3' } }
    if (seq === 35) { type = 'tool/result'; data = { sourceEventSeqs: [34, 33], text: 'surface' } }
    lines.push(event(seq, type, data))
  }
  return lines
}

test('planRewrite 删 catalog 后 seq 连续、引用全部重映射且指向更早', () => {
  const lines = buildFixture()
  const plan = planRewrite(lines, ['drop-a'], ['drop-b'])
  assert.deepEqual(plan.removed.map(row => row.id), ['drop-a'])
  assert.equal(plan.catalogIn, 2)
  assert.equal(plan.kept.length, 40) // 1 头 + 39 事件
  assert.equal(plan.renumberedFrom, 40)
  assert.equal(plan.renumberedTo, 39)
  assert.equal(plan.headerSeqRemapped, 4) // 3 处顶层 + 1 处嵌套
  assert.equal(plan.sourceEventSeqRemapped, 2)
  assert.equal(plan.seeded, false)

  const events = plan.kept.slice(1).map(line => JSON.parse(line))
  for (let index = 0; index < events.length; index++) assert.equal(events[index].seq, index)

  // old 10 -> new 9，引用 old 9 -> new 8
  assert.equal(events[9].data.headerSeq, 8)
  // old 25 -> new 24，引用 old 7 -> new 6；嵌套的 old 24 -> 23
  assert.equal(events[24].data.headerSeq, 6)
  assert.equal(events[24].data.nested.headerSeq, 23)
  // old 35 -> new 34，sourceEventSeqs old 34/33 -> 33/32
  assert.deepEqual(events[34].data.sourceEventSeqs, [33, 32])
  // data.seq 不是引用：保持原值，不能被重映射
  assert.equal(events[0].data.seq, 900)

  for (const event of events) {
    for (const ref of (event.data?.sourceEventSeqs || [])) assert.ok(ref < event.seq)
    if (event.data?.headerSeq !== undefined) assert.ok(event.data.headerSeq < event.seq)
    if (event.data?.nested?.headerSeq !== undefined) assert.ok(event.data.nested.headerSeq < event.seq)
  }

  // 未删事件除 seq/两处引用外深度相等（删除的 catalog 除外）
  const original = lines.slice(1).map(normalized).filter(row => row.type !== 'subagent/catalog' || row.data.childId !== 'drop-a')
  assert.deepEqual(events.map(event => normalized(JSON.stringify(event))), original)

  const invariants = assertLogInvariants(plan.kept)
  assert.deepEqual(invariants, { ok: true, events: 39 })
})

test('种子日志：继承前缀与切点原样保留，只重排切点之后', () => {
  const header = JSON.stringify({
    type: 'session', version: 4, id: 'session-renumber-seeded', createdAt: 1,
    cwd: 'C:\\tmp', isSeeded: true, delegationDepth: 0,
  })
  const prefix = [
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'subagent/catalog', { childId: 'prefix-child', name: 'prefix' }),
    event(2, 'session/end-seed', { inherited: true, inheritedEventCount: 2 }),
  ]
  const suffix = [
    event(3, 'developer/message', { headerSeq: 1, text: 'after seed' }),
    event(4, 'subagent/catalog', { childId: 'suffix-child', name: 'suffix' }),
    event(5, 'turn/end', { turn: 2 }),
  ]
  const lines = [header, ...prefix, ...suffix]
  const plan = planRewrite(lines, ['prefix-child', 'suffix-child'], [])
  assert.deepEqual(plan.removed.map(row => row.id), ['suffix-child'], '继承前缀里的 catalog 不可删')
  assert.equal(plan.seedCut, 2)
  assert.equal(plan.kept.length, 6) // 头 + 3 条前缀 + 2 条后缀
  assert.deepEqual(plan.kept.slice(1, 4), prefix, '继承前缀必须逐字节不变')
  const events = plan.kept.slice(1).map(line => JSON.parse(line))
  for (let index = 0; index < events.length; index++) assert.equal(events[index].seq, index)
  assert.equal(events[3].type, 'developer/message')
  assert.equal(events[3].data.headerSeq, 1)
  assert.equal(assertLogInvariants(plan.kept).ok, true)
})

test('反向引用无法映射时 planRewrite fail-closed', () => {
  const base = [HEADER]
  for (let seq = 0; seq < 6; seq++) {
    base.push(event(seq, seq === 2 ? 'subagent/catalog' : 'turn/event', seq === 2 ? { childId: 'gone' } : { index: seq }))
  }
  // 引用被删除的 catalog（seq 2）
  const brokenHeader = [...base.slice(0, -1), event(5, 'developer/message', { headerSeq: 2 })]
  assert.throws(() => planRewrite(brokenHeader, ['gone'], []), /引用的 seq 2 不存在|不早于/)

  // 引用不存在的 seq
  const brokenMissing = [...base.slice(0, -1), event(5, 'tool/result', { sourceEventSeqs: [99] })]
  assert.throws(() => planRewrite(brokenMissing, ['gone'], []), /引用的 seq 99 不存在/)

  // 引用不早于当前事件（自引用）
  const brokenSelf = [...base.slice(0, -1), event(5, 'tool/result', { sourceEventSeqs: [5] })]
  assert.throws(() => planRewrite(brokenSelf, ['gone'], []), /不早于当前事件/)
})

test('assertLogInvariants 拒绝空号、首行非头、引用越界', () => {
  const lines = buildFixture()
  const plan = planRewrite(lines, ['drop-a'], ['drop-b'])
  assert.equal(assertLogInvariants(plan.kept).ok, true)

  const gap = [...plan.kept]
  gap[3] = JSON.stringify({ ...JSON.parse(gap[3]), seq: 99 })
  const gapCheck = assertLogInvariants(gap)
  assert.equal(gapCheck.ok, false)
  assert.match(gapCheck.reason, /seq=99/)

  const notHeader = [...plan.kept]
  notHeader[0] = JSON.stringify({ type: 'turn/start', seq: 0, data: {} })
  assert.equal(assertLogInvariants(notHeader).ok, false)

  const badRef = [...plan.kept]
  badRef[5] = JSON.stringify({ ...JSON.parse(badRef[5]), data: { headerSeq: 999 } })
  const refCheck = assertLogInvariants(badRef)
  assert.equal(refCheck.ok, false)
  assert.match(refCheck.reason, /headerSeq 引用 999 不存在/)
})
