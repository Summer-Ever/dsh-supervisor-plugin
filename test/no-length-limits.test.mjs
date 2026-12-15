// 长度上限已取消：证据 / 验收 / 范围 不再因字数被拒，只保留「非空」校验。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-supervisor-nolimit-'))
process.env.SUPERVISOR_HOME = HOME
process.env.SUPERVISOR_DELEGATION_TIMEOUT_MS = '1000'

const { apply } = await import('../index.js')
const db = await import('../src/store.mjs')
const jobs = await import('../src/subordinates.mjs')
const { TOOL_SCHEMAS } = await import('../src/schema.mjs')

after(() => rmSync(HOME, { recursive: true, force: true }))

const LEAD = 'lead-nolimit'
await db.registerSession({ sessionId: LEAD, cwd: '', title: '夹具主管' })
await db.setSessionFlags(LEAD, { supervisor: true, enabled: true })

function fixture(id) {
  const tools = {}, handlers = new Map()
  const context = who => ({ agent: { session: { id: who }, ctx: { tools: { guard: () => () => {} } } } })
  const ctx = {
    inject(_, use) { use(ctx) },
    logger: { warn() {} },
    on(event, fn) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(fn) },
    emit(event, payload) { for (const fn of handlers.get(event) || []) fn(payload) },
    tools: { register(t) { tools[t.name] = t } },
    systemPrompt: { section() {} },
    agents: { get: () => null },
    subagents: { startActivation() { return { result: new Promise(() => {}) } } },
  }
  apply(ctx, { watch: false })
  return { tools, call: (key, args = {}, who = id) => tools[`supervisor_${key}`].execute(args, context(who)) }
}

test('schema 不再声明长度上限，只保留非空约束', () => {
  const dispatch = TOOL_SCHEMAS.supervisor_dispatch.properties
  const batchItem = TOOL_SCHEMAS.supervisor_dispatch_batch.properties.tasks.items.properties
  const review = TOOL_SCHEMAS.supervisor_review.properties
  for (const props of [dispatch, batchItem]) {
    assert.equal(props.scope.maxLength, undefined)
    assert.equal(props.acceptance.maxLength, undefined)
  }
  assert.equal(review.evidence.maxLength, undefined)
  assert.equal(review.evidence.minLength, 1)
  for (const props of [dispatch, batchItem]) {
    assert.match(props.scope.description, /简短/)
    assert.match(props.acceptance.description, /简短/)
  }
  assert.match(review.evidence.description, /简短/)
})

test('范围 5000 字、验收 5000 字：supervisor_dispatch 成功', async t => {
  const f = fixture(LEAD)
  const long = '验'.repeat(5000)
  const res = await f.call('dispatch', { task: '长字段派工', scope: long, acceptance: long })
  assert.equal(res.ok, true)
  const row = jobs.loadSubordinateRaw(res.child_id)
  assert.equal(row.scope.length, 5000)
  assert.equal(row.acceptance.length, 5000)
  t.diagnostic(`dispatch ok=true child=${res.child_id} scope=${row.scope.length}字 acceptance=${row.acceptance.length}字`)
})

test('范围 5000 字、验收 5000 字：supervisor_dispatch_batch 成功', async t => {
  const f = fixture(LEAD)
  const long = '批'.repeat(5000)
  const res = await f.call('dispatch_batch', { tasks: [{ task: '批量长字段', scope: long, acceptance: long }] })
  assert.equal(res.failed.length, 0)
  assert.equal(res.dispatched.length, 1)
  const row = jobs.loadSubordinateRaw(res.dispatched[0].child_id)
  assert.equal(row.scope.length, 5000)
  assert.equal(row.acceptance.length, 5000)
  t.diagnostic(`dispatch_batch ok dispatched=${res.dispatched.length} failed=${res.failed.length} scope=${row.scope.length}字 acceptance=${row.acceptance.length}字`)
})

test('证据 5000 字：supervisor_review 成功；空证据仍被拒', async t => {
  const f = fixture(LEAD)
  const { child_id } = await f.call('dispatch', { task: '长证据验收' })
  jobs.updateSubordinate(child_id, { status: 'done', closedAt: Date.now() })
  const evidence = '证'.repeat(5000)
  const res = await f.call('review', { child_id, decision: 'accepted', evidence })
  assert.equal(res.review.decision, 'accepted')
  assert.equal(res.review.evidence.length, 5000)
  t.diagnostic(`review ok decision=${res.review.decision} evidence=${res.review.evidence.length}字`)
  await assert.rejects(() => f.call('review', { child_id, decision: 'accepted', evidence: '   ' }), /非空证据/)
  await assert.rejects(() => f.call('review', { child_id, decision: 'accepted', evidence: '' }), /非空证据/)
  t.diagnostic('空证据（含纯空白）仍被拒：需提供验收结论和非空证据或缺口')
})

test('范围/验收给了就必须非空：空值仍被拒', async t => {
  const f = fixture(LEAD)
  await assert.rejects(() => f.call('dispatch', { task: '空范围', scope: '   ' }), /scope 不能为空/)
  await assert.rejects(() => f.call('dispatch', { task: '空验收', acceptance: '' }), /acceptance 不能为空/)
  await assert.rejects(() => f.call('dispatch', { task: '类型错误', scope: 42 }), /scope 须为文本/)
  t.diagnostic('空 scope / 空 acceptance / 非字符串 scope 均被拒')
})
