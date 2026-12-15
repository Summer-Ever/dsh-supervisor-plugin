// 记忆工具接线回归（全局注册语义）：5 个记忆工具经 scope.tools.register 全局注册，
// 主管会话 / 普通非主管会话 / 下属子代理会话一律可见可调用；不存在任何按会话的可见性门；
// global 作用域仍需用户在当前请求里明确要求；add→list→search→update→remove 在临时目录内往返；
// 两个不同会话的会话级记忆互不串读。
// 方式与 report-tool-visibility.test.mjs 相同：构造最小 ctx 走 index.js 的
// ctx.inject(['tools'])/(['systemPrompt'])，捕获 register 结果、include provider 与小节。
// SUPERVISOR_HOME 与 DSH_HOME 都指向临时目录，绝不读写真实的 ~/.dsh/session-memory。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(os.tmpdir(), 'sup-memory-home-'))
const cleanupDirs = [home]
process.env.SUPERVISOR_HOME = home
// 双保险：即便 dataDir 解析回退默认值，也只会落到临时目录，不会碰真实记忆。
process.env.DSH_HOME = home
after(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true })
})

const { apply } = await import('../index.js')
const jobs = await import('../src/subordinates.mjs')
const { resolveDataDir } = await import('../src/memory-store.mjs')
const { POLICY_TEXT } = await import('../src/memory-render.mjs')

const MEMORY_TOOLS = ['memory_add', 'memory_list', 'memory_search', 'memory_update', 'memory_remove']

function fixture() {
  const providers = []
  const sections = []
  const registered = {}
  const ctx = {
    inject(_, use) { use(ctx) },
    on() { return () => {} },
    logger: { warn() {} },
    tools: {
      register(tool) { registered[tool.name] = tool },
      include(p) { providers.push(p) },
      guard() { return () => {} },
    },
    systemPrompt: { section(s) { sections.push(s) } },
    agents: { get: () => null },
    subagents: { startActivation() { return { result: new Promise(() => {}) } } },
  }
  // 每个 fixture 用独立临时 dataDir，避免用例之间互相看到对方写入的条目。
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'sup-memory-data-'))
  cleanupDirs.push(dataDir)
  apply(ctx, { watch: false, memory: { dataDir } })
  const memoryNames = () => Object.keys(registered).filter(n => n.startsWith('memory_')).sort()
  const memoryTool = name => registered[name]
  // 可见性门残留探测：任何 include provider 都不应按会话提供记忆工具。
  const providerMemory = agent => providers.flatMap(p => p.getAll?.(agent) ?? []).filter(t => String(t?.name ?? '').startsWith('memory_'))
  const providerGet = (name, agent) => providers.map(p => p.get?.(name, agent)).find(Boolean)
  const section = () => sections.find(s => s.name === 'supervisor-session-memory')
  return {
    providers, sections, registered, memoryNames, memoryTool, providerMemory, providerGet, dataDir,
    section: section(),
    sectionText: id => {
      const s = section()
      return s ? s.text({ agent: { session: { id } } }) : undefined
    },
  }
}

// 带事件流的会话：policy 的 latestUserText 只认 type==='user/message' 且 source.kind==='user'。
const sessionWith = (id, text) => ({
  id,
  events: text == null ? [] : [{ type: 'user/message', data: { source: { kind: 'user' }, content: text } }],
})
const execOf = (id, text) => ({ agent: { session: sessionWith(id, text) } })

test('记忆工具经 scope.tools.register 全局注册，5 个工具齐全且无可见性门 provider', () => {
  const f = fixture()
  assert.deepEqual(f.memoryNames(), [...MEMORY_TOOLS].sort())
  for (const name of MEMORY_TOOLS) {
    const tool = f.memoryTool(name)
    assert.equal(tool.name, name)
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters?.type, 'object')
    assert.equal(typeof tool.execute, 'function')
  }
  // 不存在按会话判定记忆工具可见性的 include provider。
  for (const agent of [{ session: { id: 'any-session' } }, undefined, {}]) {
    assert.deepEqual(f.providerMemory(agent), [], 'include provider 不得提供记忆工具')
    assert.equal(f.providerGet('memory_add', agent), undefined)
  }
})

test('主管会话能看到并调用全部 5 个记忆工具', async () => {
  const f = fixture()
  for (const name of MEMORY_TOOLS) assert.equal(f.memoryTool(name)?.name, name)
  const added = await f.memoryTool('memory_add').execute({ content: '主管会话写入' }, execOf('boss-visible', '帮我记住这件事'))
  assert.equal(added.scope, 'session')
  const listed = await f.memoryTool('memory_list').execute({}, execOf('boss-visible', null))
  assert.equal(listed.entries.length, 1)
})

test('普通非主管会话能看到并调用记忆工具', async () => {
  const f = fixture()
  assert.deepEqual(f.memoryNames(), [...MEMORY_TOOLS].sort())
  const added = await f.memoryTool('memory_add').execute({ content: '普通会话写入' }, execOf('plain-session', '帮我记住这件事'))
  assert.equal(added.scope, 'session')
  const listed = await f.memoryTool('memory_list').execute({}, execOf('plain-session', null))
  assert.equal(listed.entries.length, 1)
  assert.equal(listed.entries[0].content, '普通会话写入')
})

test('下属子代理会话能看到并调用记忆工具', async () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-open', supervisor: 'boss-sub', title: 't', task: 't' })
  assert.deepEqual(f.memoryNames(), [...MEMORY_TOOLS].sort())
  const added = await f.memoryTool('memory_add').execute({ content: '子代理写入' }, execOf('child-open', '帮我记住这件事'))
  assert.equal(added.scope, 'session')
  const listed = await f.memoryTool('memory_list').execute({}, execOf('child-open', null))
  assert.equal(listed.entries.length, 1)
  assert.equal(listed.entries[0].content, '子代理写入')
})

test('global 作用域在无显式请求时被拒绝', async () => {
  const f = fixture()
  const add = f.memoryTool('memory_add')
  // ① 没带 confirm_global。
  await assert.rejects(() => add.execute({ content: 'x', scope: 'global' }, execOf('s-global', '记入全局记忆')), /confirm_global=true/)
  // ② 带了 confirm_global，但当前用户请求没提全局记忆。
  await assert.rejects(
    () => add.execute({ content: 'x', scope: 'global', confirm_global: true }, execOf('s-global', '帮我记住这件事')),
    /explicitly say/,
  )
  // ③ 事件流读不到用户消息（fail-closed）。
  await assert.rejects(
    () => add.execute({ content: 'x', scope: 'global', confirm_global: true }, execOf('s-global', null)),
    /explicitly say/,
  )
  // ④ 明确否定全局记忆。
  await assert.rejects(
    () => add.execute({ content: 'x', scope: 'global', confirm_global: true }, execOf('s-global', '不要写入全局记忆')),
    /explicitly say/,
  )
  // ⑤ update 同样受约束。
  await assert.rejects(
    () => f.memoryTool('memory_update').execute({ id: 'abc', content: 'x', scope: 'global', confirm_global: true }, execOf('s-global', '改一下')),
    /explicitly say/,
  )
  // ⑥ 正例：用户明确要求记入全局记忆时放行。
  const entry = await add.execute({ content: '全局条目', scope: 'global', confirm_global: true }, execOf('s-global', '请记入全局记忆'))
  assert.equal(entry.scope, 'global')
})

test('add→list→search→update→remove 在临时目录内往返成功', async () => {
  const f = fixture()
  const exec = execOf('s-roundtrip', '帮我记住这件事')

  const added = await f.memoryTool('memory_add').execute({ content: '用户喜欢简洁的回答' }, exec)
  assert.equal(added.scope, 'session')
  assert.ok(added.id)

  const listed = await f.memoryTool('memory_list').execute({}, exec)
  assert.equal(listed.scope, 'all')
  assert.equal(listed.entries.length, 1)
  assert.equal(listed.entries[0].scope, 'session')
  assert.equal(listed.entries[0].content, '用户喜欢简洁的回答')

  const found = await f.memoryTool('memory_search').execute({ query: '简洁' }, exec)
  assert.equal(found.entries.length, 1)
  const missing = await f.memoryTool('memory_search').execute({ query: '不存在的词' }, exec)
  assert.equal(missing.entries.length, 0)

  const updated = await f.memoryTool('memory_update').execute({ id: added.id.slice(0, 8), content: '用户喜欢极简的回答' }, exec)
  assert.equal(updated.id, added.id)
  assert.equal(updated.content, '用户喜欢极简的回答')

  const removed = await f.memoryTool('memory_remove').execute({ id: added.id }, exec)
  assert.equal(removed.removed.id, added.id)
  const empty = await f.memoryTool('memory_list').execute({}, exec)
  assert.equal(empty.entries.length, 0)

  // 落盘位置必须在临时 dataDir 内，且没有写到默认目录。
  assert.ok(existsSync(path.join(f.dataDir, 'sessions')), '会话记忆文件应写在临时 dataDir 下')
  assert.equal(existsSync(path.join(home, 'session-memory')), false, '不得写到默认 dataDir')
})

test('两个不同会话的会话级记忆互不串读', async () => {
  const f = fixture()
  const a = execOf('sess-a', '帮我记住这件事')
  const b = execOf('sess-b', '帮我记住这件事')

  await f.memoryTool('memory_add').execute({ content: 'A 的私密记忆' }, a)
  await f.memoryTool('memory_add').execute({ content: 'B 的私密记忆' }, b)

  const listA = await f.memoryTool('memory_list').execute({ scope: 'session' }, a)
  const listB = await f.memoryTool('memory_list').execute({ scope: 'session' }, b)
  assert.deepEqual(listA.entries.map(e => e.content), ['A 的私密记忆'])
  assert.deepEqual(listB.entries.map(e => e.content), ['B 的私密记忆'])

  // B 搜不到 A 的会话级内容，A 也搜不到 B 的。
  assert.equal((await f.memoryTool('memory_search').execute({ query: 'A 的私密', scope: 'session' }, b)).entries.length, 0)
  assert.equal((await f.memoryTool('memory_search').execute({ query: 'B 的私密', scope: 'session' }, a)).entries.length, 0)
})

test('系统提示小节对所有会话注入记忆使用规则文本', () => {
  const f = fixture()
  jobs.registerSubordinate({ sessionId: 'child-prompt', supervisor: 'boss-prompt', title: 't', task: 't' })
  assert.ok(f.section, '应注册记忆小节')
  assert.equal(f.section.order, 3200)
  for (const id of ['boss-prompt', 'child-prompt', 'plain-prompt']) {
    assert.ok(f.sectionText(id).includes(POLICY_TEXT), `${id} 的小节应包含记忆使用规则文本`)
  }
  assert.equal(f.sectionText(undefined), '')
})

test('dataDir 默认解析与原插件一致（$DSH_HOME/session-memory）', () => {
  assert.equal(resolveDataDir({}), path.join(process.env.DSH_HOME, 'session-memory'))
  assert.equal(resolveDataDir({ dataDir: 'X' }), 'X')
})
