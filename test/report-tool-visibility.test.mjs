// supervisor_report 可见性门回归：已关闭（closedAt 非空）的下属在续聊轮次仍须看到该工具。
// 方式：构造最小 ctx 走 index.js 的 tools 注入点（ctx.inject(['tools'])），捕获 scope.tools.include
// 注册的 provider，再用 provider.get / getAll 直接判定可见性；不导出、不改动 index.js 的封装。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('.', import.meta.url))
const home = mkdtempSync(path.join(root, 'sandbox-'))
process.env.SUPERVISOR_HOME = home
after(() => {
  assert.equal(path.dirname(home), path.resolve(root))
  assert.match(path.basename(home), /^sandbox-\w{6}$/)
  rmSync(home, { recursive: true })
})
const { apply } = await import('../index.js')
const db = await import('../src/store.mjs')
const jobs = await import('../src/subordinates.mjs')

function fixture() {
  const handlers = new Map()
  const registered = {}
  let provider = null
  const ctx = {
    inject(_, use) { use(ctx) },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    logger: { warn() {} },
    tools: {
      register(tool) { registered[tool.name] = tool },
      include(p) { provider = p },
      guard() { return () => {} },
    },
    systemPrompt: { section() {} },
    agents: { get: () => null },
    subagents: { startActivation() { return { result: new Promise(() => {}) } } },
  }
  apply(ctx, { watch: false })
  assert.ok(provider, 'report 工具应通过 scope.tools.include 注册可见性 provider')
  const agent = id => ({ session: { id } })
  return {
    registered,
    // 每次判定前清读缓存，避免 500ms TTL 让刚写入的登记读不到。
    all(id) { db.clearStateCache(); return provider.getAll(agent(id)) },
    get(name, id) { db.clearStateCache(); return provider.get(name, agent(id)) },
    rawGetAll(agent) { db.clearStateCache(); return provider.getAll(agent) },
    definition(id) { return this.get('supervisor_report', id) },
    execute(id, args = {}) {
      return this.definition(id).execute(args, { agent: agent(id) })
    },
  }
}

test('在跑（未关闭）的下属会话可见 supervisor_report', () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-open', supervisor: 'boss', title: 't', task: 't' })
  assert.equal(f.all('child-open').length, 1)
  assert.equal(f.definition('child-open')?.name, 'supervisor_report')
  // 同一 provider 不放行其他工具名。
  assert.equal(f.get('supervisor_dispatch', 'child-open'), undefined)
})

test('已关闭（closedAt 非空）的下属会话在续聊轮次仍可见 supervisor_report', () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-closed', supervisor: 'boss', title: 't', task: 't' })
  // 与 index.js:316 首轮 done 汇报写 closedAt 的路径等价。
  jobs.closeSubordinate('child-closed', 'reported-done')
  assert.ok(Number(jobs.loadSubordinateRaw('child-closed').closedAt) > 0)
  assert.equal(jobs.loadSubordinate('child-closed'), null, 'loadSubordinate 对已关闭登记返回 null（修复前据此隐藏工具）')
  assert.equal(f.all('child-closed').length, 1, '已关闭的下属仍须看到工具')
  assert.equal(f.definition('child-closed')?.name, 'supervisor_report')
})

test('主管会话 / 非下属会话不可见', () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-open', supervisor: 'boss', title: 't', task: 't' })
  for (const id of ['boss', 'plain-session', 'child-open-other']) {
    assert.deepEqual(f.all(id), [], `${id} 不应看到 supervisor_report`)
    assert.equal(f.definition(id), undefined)
  }
  // 登记存在但 sessionId 与当前会话不一致（文件 id 与内容不符）同样不可见。
  db.writeJson(jobs.subordinateFile('child-mismatch'), { sessionId: 'someone-else', closedAt: 0, dispatchedAt: Date.now() })
  assert.deepEqual(f.all('child-mismatch'), [])
  assert.equal(f.definition('child-mismatch'), undefined)
})

test('session id 为空不可见', () => {
  const f = fixture()
  for (const agent of [undefined, {}, { session: {} }, { session: { id: '' } }, { session: { id: null } }]) {
    assert.deepEqual(f.rawGetAll(agent), [], `agent=${JSON.stringify(agent)} 不应看到 supervisor_report`)
  }
})

test('已关闭登记再次汇报只回 duplicate，不产生重复回调', async () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-dup', supervisor: 'boss', title: 't', task: 't' })
  jobs.closeSubordinate('child-dup', 'reported-done')
  const before = jobs.loadSubordinateRaw('child-dup')
  const ack = await f.execute('child-dup', { outcome: 'done', summary: '重报一次' })
  assert.equal(ack.ok, true)
  assert.equal(ack.duplicate, true, '已关闭登记的再次汇报应回 duplicate（index.js:354 isTerminalRecord 分支）')
  assert.equal(ack.delivered, undefined, '不得再次进入 publish/deliver 投递回调')
  const after = jobs.loadSubordinateRaw('child-dup')
  assert.equal(after.reports, before.reports, '不得再写一条汇报记录')
  assert.equal(after.lastReportAt, before.lastReportAt, '不得刷新 lastReportAt')
  assert.equal(after.callbackAt, before.callbackAt, '不得再次投递回调')
})

test('超 TTL 的登记现在也可见（有意不引入 TTL 隐藏）', () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-old', supervisor: 'boss', title: 't', task: 't', dispatchedAt: Date.now() - 30 * 60 * 60 * 1000 })
  assert.equal(jobs.loadSubordinate('child-old'), null, 'loadSubordinate 会按 TTL 隐藏')
  assert.equal(f.all('child-old').length, 1, '可见性门改用原始登记后不再按 TTL 隐藏')
})

test('非下属会话即便拿到定义，execute 仍拒绝上报', async () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-open', supervisor: 'boss', title: 't', task: 't' })
  const definition = f.definition('child-open')
  const ack = await definition.execute({ outcome: 'running', summary: 'x' }, { agent: { session: { id: 'boss' } } })
  assert.equal(ack.ok, false)
  assert.equal(ack.ignored, true)
  assert.equal(ack.reason, 'not_subordinate')
})
