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
const guard = await import('../src/self-work-guard.mjs')

/** 假 Cordis 上下文：捕获 systemPrompt section 与 session/event 监听。 */
function fixture(ids) {
  const list = Array.isArray(ids) ? ids : [ids]
  const handlers = new Map()
  const tools = {}
  const warnings = []
  const injected = new Map(list.map(id => [id, []]))
  let section
  const ctx = {
    inject(_, use) { use(ctx) },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    logger: { warn: warning => warnings.push(warning) },
    tools: { register(tool) { tools[tool.name] = tool } },
    systemPrompt: { section(s) { section = s } },
    agents: { get: key => injected.has(key) ? { inject: message => injected.get(key).push(message) } : null },
    subagents: { startActivation() { return { result: new Promise(() => {}) } } },
  }
  apply(ctx, { watch: false })
  const context = id => ({ agent: { session: { id }, ctx: { tools: { guard: () => () => {} } } } })
  return {
    ctx, tools, warnings, injected,
    emit(id, event) { handlers.get('session/event')?.({ id }, event) },
    call(key, args = {}, id = list[0]) { return tools[`supervisor_${key}`].execute(args, context(id)) },
    prompt(id = list[0]) { return section.text(context(id)) },
    toolCall(id, turn, name, args) {
      const payload = typeof args === 'string' ? args : JSON.stringify(args)
      handlers.get('session/event')?.({ id }, { type: 'tool/call', data: { turn, step: 0, callId: `${name}-${turn}`, name, arguments: payload } })
    },
    turnStart(id, turn) { handlers.get('session/event')?.({ id }, { type: 'turn/start', data: { turn } }) },
  }
}

test('内置规则：第 1、2 个文件不触发，第 3 个触发并追加系统提示', async () => {
  const f = fixture('guard-a')
  await f.call('enable')
  // ⑤ 内置规则文本必须出现在注入结果里。
  assert.match(f.prompt(), /主管绝对不允许自己干活/)
  assert.match(f.prompt(), /一切实施必须 supervisor_dispatch 给执行子代理/)
  assert.doesNotMatch(f.prompt(), /强制提示/)

  f.turnStart('guard-a', 1)
  f.toolCall('guard-a', 1, 'write', { file_path: path.join(home, 'one.js'), content: '' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  f.toolCall('guard-a', 1, 'edit', { file_path: path.join(home, 'two.js'), old_string: 'a', new_string: 'b' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  f.toolCall('guard-a', 1, 'write', { file_path: path.join(home, 'three.js'), content: '' })
  const prompt = f.prompt()
  assert.match(prompt, /⚠ 强制提示：本回合主管已直接编辑 3 个文件（>2）/)
  assert.match(prompt, /one\.js/)
  assert.match(prompt, /three\.js/)
  assert.deepEqual(f.warnings, [])
})

test('同一路径重复编辑不重复计数', async () => {
  const f = fixture('guard-dup')
  await f.call('enable')
  f.turnStart('guard-dup', 1)
  const same = path.join(home, 'same.js')
  for (let i = 0; i < 4; i++) f.toolCall('guard-dup', 1, 'write', { file_path: same, content: `v${i}` })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  // 不同分隔符写法也指向同一文件，不应重复计数。
  f.toolCall('guard-dup', 1, 'edit', { file_path: same.replaceAll('\\', '/'), old_string: 'a', new_string: 'b' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  f.toolCall('guard-dup', 1, 'write', { file_path: path.join(home, 'other.js'), content: '' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  f.toolCall('guard-dup', 1, 'write', { file_path: path.join(home, 'third.js'), content: '' })
  assert.match(f.prompt(), /已直接编辑 3 个文件/)
})

test('不同会话互不干扰', async () => {
  const f = fixture(['guard-x', 'guard-y'])
  await f.call('enable', {}, 'guard-x')
  await f.call('enable', {}, 'guard-y')
  f.turnStart('guard-x', 1)
  f.turnStart('guard-y', 1)
  const files = ['x1.js', 'x2.js', 'x3.js'].map(name => path.join(home, name))
  for (const file of files) f.toolCall('guard-x', 1, 'write', { file_path: file, content: '' })
  assert.match(f.prompt('guard-x'), /强制提示/)
  f.toolCall('guard-y', 1, 'write', { file_path: path.join(home, 'y1.js'), content: '' })
  assert.doesNotMatch(f.prompt('guard-y'), /强制提示/)
  // 未启用主管协议的会话完全不计数。
  f.toolCall('nobody', 1, 'write', { file_path: path.join(home, 'n1.js'), content: '' })
  assert.equal(f.prompt('nobody'), '')
})

test('回合边界清零，新回合重新计数', async () => {
  const f = fixture('guard-turn')
  await f.call('enable')
  f.turnStart('guard-turn', 1)
  for (const name of ['t1.js', 't2.js', 't3.js']) f.toolCall('guard-turn', 1, 'write', { file_path: path.join(home, name), content: '' })
  assert.match(f.prompt(), /强制提示/)
  f.turnStart('guard-turn', 2)
  assert.doesNotMatch(f.prompt(), /强制提示/)
  for (const name of ['t4.js', 't5.js']) f.toolCall('guard-turn', 2, 'write', { file_path: path.join(home, name), content: '' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  f.toolCall('guard-turn', 2, 'write', { file_path: path.join(home, 't6.js'), content: '' })
  assert.match(f.prompt(), /已直接编辑 3 个文件/)
})

test('apply_patch 一次命中多文件也算多个；str_replace_editor 的 view 不计数', async () => {
  const patch = fixture('guard-patch')
  await patch.call('enable')
  patch.turnStart('guard-patch', 1)
  const input = [
    '*** Begin Patch',
    `*** Add File: ${path.join(home, 'p1.js')}`,
    '+1',
    `*** Update File: ${path.join(home, 'p2.js')}`,
    '@@',
    '-a',
    '+b',
    `*** Delete File: ${path.join(home, 'p3.js')}`,
    '*** End Patch',
  ].join('\n')
  patch.toolCall('guard-patch', 1, 'apply_patch', { input })
  assert.match(patch.prompt(), /已直接编辑 3 个文件/)

  const editor = fixture('guard-editor')
  await editor.call('enable')
  editor.turnStart('guard-editor', 1)
  for (const name of ['e1.js', 'e2.js', 'e3.js']) {
    editor.toolCall('guard-editor', 1, 'str_replace_editor', { command: 'view', path: path.join(home, name) })
  }
  assert.doesNotMatch(editor.prompt(), /强制提示/)
  for (const name of ['e1.js', 'e2.js', 'e3.js']) {
    editor.toolCall('guard-editor', 1, 'str_replace_editor', { command: 'create', path: path.join(home, name), file_text: '' })
  }
  assert.match(editor.prompt(), /已直接编辑 3 个文件/)
})

test('一次性 notice：每回合只投递一次', async () => {
  const f = fixture('guard-notice')
  await f.call('enable')
  f.turnStart('guard-notice', 1)
  for (const name of ['n1.js', 'n2.js']) f.toolCall('guard-notice', 1, 'write', { file_path: path.join(home, name), content: '' })
  assert.equal(f.injected.get('guard-notice').length, 0)
  f.toolCall('guard-notice', 1, 'write', { file_path: path.join(home, 'n3.js'), content: '' })
  assert.equal(f.injected.get('guard-notice').length, 1)
  const [message] = f.injected.get('guard-notice')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'supervisor-self-work')
  assert.equal(message.source.form, 'notice')
  assert.match(message.content[0].text, /强制提示：本回合主管已直接编辑 3 个文件/)
  f.toolCall('guard-notice', 1, 'write', { file_path: path.join(home, 'n4.js'), content: '' })
  assert.equal(f.injected.get('guard-notice').length, 1)
  f.turnStart('guard-notice', 2)
  for (const name of ['n5.js', 'n6.js', 'n7.js']) f.toolCall('guard-notice', 2, 'write', { file_path: path.join(home, name), content: '' })
  assert.equal(f.injected.get('guard-notice').length, 2)
})

test('DSH 重启（进程标识变化）后旧计数作废，不误报', async () => {
  const f = fixture('guard-restart')
  await f.call('enable')
  db.writeJson(guard.SELF_WORK_FILE(), {
    version: 1,
    process: 'dead-process@1',
    updatedAt: Date.now(),
    sessions: {
      'guard-restart': { sessionId: 'guard-restart', turnKey: 'turn:1', turn: 1, startedAt: Date.now(), updatedAt: Date.now(), paths: ['a.js', 'b.js', 'c.js'], keys: ['a', 'b', 'c'], noticeTurnKey: '', notifiedAt: 0 },
    },
  })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  // 新进程里重新计数仍然从 0 开始。
  f.turnStart('guard-restart', 1)
  f.toolCall('guard-restart', 1, 'write', { file_path: path.join(home, 'r1.js'), content: '' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
})

test('工具参数解析：非法 JSON 与非写入工具都不计数', () => {
  assert.deepEqual(guard.parseToolArguments(''), {})
  assert.deepEqual(guard.parseToolArguments('not json'), {})
  assert.deepEqual(guard.parseToolArguments('{"file_path":"x"}'), { file_path: 'x' })
  assert.deepEqual(guard.pathsOfToolCall('read', { file_path: 'x' }), [])
  assert.deepEqual(guard.pathsOfToolCall('write', {}), [])
  assert.deepEqual(guard.pathsOfToolCall('write', { file_path: ' x ' }), ['x'])
  assert.deepEqual(guard.pathsOfToolCall('multi_edit', { edits: [{ file_path: 'a' }, { path: 'b' }] }), ['a', 'b'])
  assert.deepEqual(guard.pathsOfToolCall('rename_file', { from: 'a', to: 'b' }), ['a', 'b'])
  assert.deepEqual(guard.pathsOfToolCall('apply_patch', { input: '*** Begin Patch\n*** End Patch' }), [])
})
