// 管理类工具鉴权 + dispatch 不再自封主管 + 全局规则备份 + 自干护栏加固 的独立回归测试。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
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
const guard = await import('../src/self-work-guard.mjs')

function fixture(ids) {
  const list = Array.isArray(ids) ? ids : [ids]
  const handlers = new Map()
  const tools = {}
  const warnings = []
  let section
  const ctx = {
    inject(_, use) { use(ctx) },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    logger: { warn: warning => warnings.push(warning) },
    tools: { register(tool) { tools[tool.name] = tool } },
    systemPrompt: { section(s) { section = s } },
    agents: { get: () => null },
    subagents: { startActivation() { return { result: new Promise(() => {}) } } },
  }
  apply(ctx, { watch: false })
  const context = id => ({ agent: { session: { id }, ctx: { tools: { guard: () => () => {} } } } })
  return {
    ctx, tools, warnings,
    call(key, args = {}, id = list[0]) { return tools[`supervisor_${key}`].execute(args, context(id)) },
    prompt(id = list[0]) { return section.text(context(id)) },
    toolCall(id, turn, name, args) {
      handlers.get('session/event')?.({ id }, { type: 'tool/call', data: { turn, step: 0, callId: `${name}-${turn}`, name, arguments: JSON.stringify(args) } })
    },
    turnStart(id, turn) { handlers.get('session/event')?.({ id }, { type: 'turn/start', data: { turn } }) },
  }
}

const MANAGEMENT = ['set_rules', 'dispatch', 'dispatch_batch', 'status', 'review', 'check_report', 'cancel', 'cleanup', 'archive', 'unarchive']

test('未启用主管模式的会话调用管理类工具一律报错，且不会自封主管', async () => {
  const f = fixture('plain-a')
  for (const key of MANAGEMENT) {
    await assert.rejects(() => f.call(key, { scope: 'local', task: 'x', child_id: 'nope' }), /未启用主管模式|不是主管会话/, `supervisor_${key} 应拒绝未授权调用`)
  }
  assert.equal(db.loadRegistry().sessions['plain-a']?.supervisor, undefined, '被拒绝的会话不得被写成主管')
  // supervisor_enable 是唯一入口，仍然可用。
  const ack = await f.call('enable')
  assert.equal(ack.supervisor, true)
})

test('未启用主管模式的会话调用 supervisor_dispatch 被拒绝并提示先 enable', async () => {
  const f = fixture('plain-b')
  await assert.rejects(() => f.call('dispatch', { task: '干活' }), /未启用主管模式.*supervisor_enable/)
  assert.equal(db.loadRegistry().sessions['plain-b']?.supervisor, undefined)
})

test('被派发的子代理会话只保留 supervisor_report', async () => {
  const f = fixture('child-a')
  jobs.registerSubordinate({ sessionId: 'child-a', supervisor: 'boss', title: 't', task: 't' })
  for (const key of [...MANAGEMENT, 'enable']) {
    await assert.rejects(() => f.call(key, { scope: 'local', task: 'x', child_id: 'nope' }), /被派发的子代理/, `supervisor_${key} 应对子代理拒绝`)
  }
  const ack = await f.call('report', { outcome: 'running', summary: '进展' }, 'child-a')
  assert.equal(ack.ok, true)
})

test('已启用主管模式的会话正常写规则；全局规则整份替换前先备份并回列被替换内容', async () => {
  const f = fixture('boss-a')
  await f.call('enable')
  const first = await f.call('set_rules', { scope: 'global', rules: ['旧规则一', '旧规则二'] })
  assert.equal(first.ok, true)
  assert.equal(first.rules, 2)
  const second = await f.call('set_rules', { scope: 'global', rules: ['新规则'] })
  assert.equal(second.ok, true)
  assert.equal(second.rules, 1)
  assert.deepEqual(second.replaced.rules, ['旧规则一', '旧规则二'])
  assert.equal(second.replaced.count, 2)
  assert.ok(second.backup_path.includes(path.join('artifacts', 'global-rules-backup-')), `备份路径应在 artifacts/ 下：${second.backup_path}`)
  assert.ok(existsSync(second.backup_path))
  const backup = JSON.parse(readFileSync(second.backup_path, 'utf8'))
  assert.deepEqual(backup.settings.globalRules, ['旧规则一', '旧规则二'])
  // 落盘内容必须与请求一致（await + 回读校验）。
  assert.deepEqual(db.loadSettings().globalRules, ['新规则'])
  // 本地作用域同样 await 并回读。
  const local = await f.call('set_rules', { scope: 'local', rules: ['本会话规则'] })
  assert.equal(local.ok, true)
  assert.deepEqual(db.loadSessionConfig('boss-a').rules, ['本会话规则'])
})

test('自干护栏：pwsh/bash/run_code/cua 按工具名计数', async () => {
  const f = fixture('guard-shell')
  await f.call('enable')
  f.turnStart('guard-shell', 1)
  f.toolCall('guard-shell', 1, 'pwsh', { command: 'Set-Content a.txt x' })
  f.toolCall('guard-shell', 1, 'bash', { command: 'echo x > b.txt' })
  assert.doesNotMatch(f.prompt(), /强制提示/)
  f.toolCall('guard-shell', 1, 'run_code', { code: 'write' })
  assert.match(f.prompt(), /强制提示：本回合主管已直接编辑 3 个/)
  f.toolCall('guard-shell', 1, 'cua', { action: 'type' })
  // shell 计数是「本回合第 N 次 shell 调用」，不是每个工具名各自从 1 开始。
  assert.match(f.prompt(), /cua 调用 #4/)
})

test('自干护栏：环境变量不得把阈值调到无限', () => {
  const saved = process.env.SUPERVISOR_SELF_WORK_LIMIT
  try {
    process.env.SUPERVISOR_SELF_WORK_LIMIT = '999999'
    assert.equal(guard.selfWorkLimit(), guard.MAX_SELF_WORK_LIMIT)
    process.env.SUPERVISOR_SELF_WORK_LIMIT = '0'
    assert.equal(guard.selfWorkLimit(), guard.DEFAULT_SELF_WORK_LIMIT)
  } finally {
    if (saved === undefined) delete process.env.SUPERVISOR_SELF_WORK_LIMIT
    else process.env.SUPERVISOR_SELF_WORK_LIMIT = saved
  }
})

test('自干护栏注册失败必须在主管上下文里明示', async () => {
  const f = fixture('boss-broken')
  await f.call('enable')
  // 让护栏注册失败（事件总线抛错），再检查主管系统提示里是否明示。
  guard.installSelfWorkGuard({ on() { throw Error('事件总线不可用') }, logger: { warn() {} } })
  assert.equal(guard.selfWorkGuardStatus().installed, false)
  assert.match(guard.selfWorkGuardWarning(), /自干护栏未生效/)
  assert.match(f.prompt('boss-broken'), /自干护栏未生效/)
})

// ---- selfWorkVerdict：放行 / 拦截 / 身份不可判定 三种情形 ----

test('自干判定：已启用主管模式的会话执行写文件/shell 被拦截', async () => {
  const f = fixture('verdict-boss')
  await f.call('enable')
  assert.equal(guard.callerIdentity('verdict-boss').identity, 'supervisor')
  const write = guard.selfWorkVerdict({ sessionId: 'verdict-boss', tool: 'write', args: { file_path: 'a.txt' } })
  assert.equal(write.decision, 'block')
  assert.equal(write.identity, 'supervisor')
  const shell = guard.selfWorkVerdict({ sessionId: 'verdict-boss', tool: 'pwsh', args: { command: 'npm test' } })
  assert.equal(shell.decision, 'block')
  // 只读/非实施类工具不受影响。
  assert.equal(guard.selfWorkVerdict({ sessionId: 'verdict-boss', tool: 'read', args: { file_path: 'a.txt' } }).decision, 'allow')
  // 没有路径的写工具调用不拦截（无法证明是实施动作）。
  assert.equal(guard.selfWorkVerdict({ sessionId: 'verdict-boss', tool: 'write', args: {} }).decision, 'allow')
})

test('自干判定：非主管会话（子代理/普通会话）一律放行', async () => {
  const f = fixture('verdict-child')
  const reg = db.loadRegistry()
  reg.sessions['verdict-child'] = { supervisor: false }
  db.saveRegistry(reg)
  assert.equal(guard.callerIdentity('verdict-child').identity, 'subordinate')
  const verdict = guard.selfWorkVerdict({ sessionId: 'verdict-child', tool: 'pwsh', args: { command: 'npm test' } })
  assert.equal(verdict.decision, 'allow')
  assert.equal(verdict.identity, 'subordinate')
  assert.equal(guard.isSupervisorSession('verdict-child'), false)
})

test('自干判定：身份不可判定（未登记 / 缺 id / 主管已停用）保守放行且不计数', async () => {
  const f = fixture('verdict-unknown')
  const missing = guard.selfWorkVerdict({ sessionId: 'never-registered', tool: 'pwsh', args: { command: 'x' } })
  assert.equal(missing.decision, 'allow')
  assert.equal(missing.identity, 'unknown')
  assert.equal(missing.reason, 'not-in-registry')
  assert.equal(guard.selfWorkVerdict({ sessionId: '', tool: 'write', args: { file_path: 'a' } }).reason, 'no-session-id')
  // 主管模式被停用：身份不可判定，同样不拦截。
  const reg = db.loadRegistry()
  reg.sessions['verdict-disabled'] = { supervisor: true, enabled: false }
  db.saveRegistry(reg)
  const disabled = guard.selfWorkVerdict({ sessionId: 'verdict-disabled', tool: 'write', args: { file_path: 'a.txt' } })
  assert.equal(disabled.decision, 'allow')
  assert.equal(disabled.identity, 'unknown')
  assert.equal(disabled.reason, 'supervisor-disabled')
  // 未知会话不得留下自干计数。
  assert.equal(guard.selfWorkWarning('never-registered'), '')
})
