// 安全守卫验证：running / root / 当前会话 / 受保护会话绝不出现在归档列表里。
// 走真实工具路径（index.js → src/archive.mjs），只把 Cordis 服务换成替身。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const backupDir = mkdtempSync(path.join(os.tmpdir(), 'sup-archive-'))
process.env.SUPERVISOR_BACKUP_DIR = backupDir
process.env.SUPERVISOR_HOME = mkdtempSync(path.join(root, 'sandbox-'))

const { apply } = await import('../index.js')
const { PROTECTED_SESSION_IDS } = await import('../src/archive.mjs')
const db = await import('../src/store.mjs')

const ROOT_ID = 'root-session-0000'
const CALLER_ID = ROOT_ID
const RUNNING_ID = 'running-child-1111'
const FLUTTER_ID = '409ec235-403e-4473-9f7f-ad54e077cdca'
const SUPERVISOR_ID = 'session-3f9bfb92-939d-4233-a8c5-294cca917633'

/** 若干 inactive + 1 running + root（root 不在 descendants 里，另加一行自称 root 的脏数据）。 */
function rows() {
  return [
    { kind: 'child', id: 'inactive-a', path: 'probe-001', label: 'probe one', mode: 'continuable', activity: 'inactive', parentId: ROOT_ID, depth: 1 },
    { kind: 'child', id: 'inactive-b', path: 'probe-002', label: 'probe two', mode: 'continuable', activity: 'inactive', parentId: ROOT_ID, depth: 1 },
    { kind: 'child', id: 'inactive-c', path: 'evict-empirical/worker-1', label: 'worker', mode: 'continuable', activity: 'inactive', parentId: ROOT_ID, depth: 1 },
    { kind: 'child', id: RUNNING_ID, path: 'runner', label: 'running one', mode: 'continuable', activity: 'running', parentId: ROOT_ID, depth: 1 },
    // 脏数据：一行声称自己就是 root / 当前会话 / 受保护会话，守卫必须照样拦下。
    { kind: 'child', id: ROOT_ID, path: 'lead', label: 'root', mode: 'continuable', activity: 'inactive', parentId: '', depth: 1 },
    { kind: 'child', id: CALLER_ID, path: 'me', label: 'caller', mode: 'continuable', activity: 'inactive', parentId: ROOT_ID, depth: 1 },
    { kind: 'child', id: FLUTTER_ID, path: 'flutter-kit', label: 'flutter', mode: 'continuable', activity: 'inactive', parentId: ROOT_ID, depth: 1 },
    { kind: 'child', id: SUPERVISOR_ID, path: 'boss', label: 'supervisor session', mode: 'continuable', activity: 'inactive', parentId: ROOT_ID, depth: 1 },
  ]
}

function fixture({ liveIds = [RUNNING_ID], archived = [], failArchive = new Set() } = {}) {
  const tools = {}
  const archivedSet = new Set(archived)
  const calls = { archive: [], unarchive: [] }
  const ctx = {
    inject(_, use) { use(ctx) },
    on() {}, effect() {},
    logger: { warn() {}, info() {} },
    tools: { register(t) { tools[t.name] = t } },
    systemPrompt: { section() {} },
    get(name) {
      if (name === 'sessions') return { get: id => (liveIds.includes(String(id)) ? { id } : undefined) }
      if (name === 'sessionQuery') return undefined
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
    agents: { get: id => (liveIds.includes(String(id)) ? { status: 'running' } : undefined) },
    subagents: {
      rootOf: () => ({ id: ROOT_ID }),
      listDescendants: async () => rows(),
    },
  }
  const registry = {
    archivedSessionIds: archivedSet,
    async archiveSession(id) {
      calls.archive.push(String(id))
      if (failArchive.has(String(id))) throw new Error('boom')
      archivedSet.add(String(id))
    },
    async unarchiveSession(id) {
      calls.unarchive.push(String(id))
      archivedSet.delete(String(id))
    },
  }
  apply(ctx, { watch: false })
  // 夹具身份准备：管理类工具（archive / unarchive）现在要求调用会话已在登记表里启用主管模式
  // （index.js requireSupervisor → supervisorToolVerdict），否则报「当前会话未启用主管模式」。
  const asSupervisor = async who => {
    const id = String(who)
    const reg = db.loadRegistry()
    reg.sessions[id] = { ...(reg.sessions[id] || {}), supervisor: true, enabled: true }
    await db.saveRegistry(reg)
  }
  const call = async (key, args = {}, who = CALLER_ID) => {
    await asSupervisor(who)
    return tools[`supervisor_${key}`].execute(args, { agent: { session: { id: who } } })
  }
  return { tools, call, registry, calls, archivedSet }
}

test('默认 dry_run=true：不归档任何会话、不写备份', async () => {
  const { call, calls } = fixture()
  const out = await call('archive', {})
  assert.equal(out.dry_run, true)
  assert.equal(out.archived.length, 0)
  assert.equal(out.backup_path, null)
  assert.deepEqual(calls.archive, [])
  assert.equal(readdirSync(backupDir).length, 0)
  assert.equal(out.eligible, 3, '三个 inactive 且未受保护的行应成为候选')
  assert.equal(out.skipped_running, 1)
})

test('守卫：running / root / 当前会话 / 受保护会话绝不在归档列表里（dry_run=false）', async () => {
  const { call, calls } = fixture()
  const out = await call('archive', { dry_run: false })
  const archivedIds = out.archived.map(r => r.id)
  console.log('[guard] archived =', JSON.stringify(archivedIds))
  console.log('[guard] skipped_running =', out.skipped_running, 'skipped_root =', out.skipped_root, 'skipped_protected =', out.skipped_protected)
  for (const forbidden of [RUNNING_ID, ROOT_ID, CALLER_ID, FLUTTER_ID, SUPERVISOR_ID]) {
    assert.ok(!archivedIds.includes(forbidden), `禁止归档 ${forbidden}`)
    assert.ok(!calls.archive.includes(forbidden), `archiveSession 不得对 ${forbidden} 调用`)
  }
  assert.deepEqual(archivedIds.sort(), ['inactive-a', 'inactive-b', 'inactive-c'])
  assert.ok(out.backup_path && readFileSync(out.backup_path, 'utf8').includes('inactive-a'))
  // 备份内容必须覆盖全部待归档会话的元数据
  const backup = JSON.parse(readFileSync(out.backup_path, 'utf8'))
  assert.equal(backup.sessions.length, 3)
  for (const row of backup.sessions) {
    for (const key of ['id', 'name', 'description', 'status', 'created_at']) assert.ok(key in row, `备份缺少 ${key}`)
  }
})

test('参数不能绕过守卫：only_inactive=false / name_pattern / limit 都不能放行 running 与 root', async () => {
  for (const args of [
    { dry_run: false, only_inactive: false },
    { dry_run: false, name_pattern: '.*' },
    { dry_run: false, name_pattern: 'lead' },
    { dry_run: false, limit: 100 },
  ]) {
    const { call, calls } = fixture()
    const out = await call('archive', args)
    const ids = out.archived.map(r => r.id)
    for (const forbidden of [RUNNING_ID, ROOT_ID, CALLER_ID, FLUTTER_ID, SUPERVISOR_ID]) {
      assert.ok(!ids.includes(forbidden), `${JSON.stringify(args)} 放行了 ${forbidden}`)
      assert.ok(!calls.archive.includes(forbidden))
    }
  }
})

test('live 检测优先于 catalog：catalog 说 inactive 但 Agent/Session 还在 → 仍然跳过', async () => {
  const { call, calls } = fixture({ liveIds: [RUNNING_ID, 'inactive-a'] })
  const out = await call('archive', { dry_run: false })
  assert.ok(!calls.archive.includes('inactive-a'))
  assert.ok(out.skipped_running >= 2)
})

test('单个会话归档失败不中断整批', async () => {
  const { call } = fixture({ failArchive: new Set(['inactive-b']) })
  const out = await call('archive', { dry_run: false })
  assert.equal(out.archived.length, 2)
  assert.equal(out.failed.length, 1)
  assert.equal(out.failed[0].id, 'inactive-b')
  assert.match(out.failed[0].reason, /boom/)
})

test('备份失败即中止：一个会话都不归档', async () => {
  const previous = process.env.SUPERVISOR_BACKUP_DIR
  // 指向一个已存在的文件，mkdirSync 必然失败
  const blocked = path.join(backupDir, 'not-a-dir')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(blocked, 'x')
  process.env.SUPERVISOR_BACKUP_DIR = blocked
  try {
    const { call, calls } = fixture()
    await assert.rejects(() => call('archive', { dry_run: false }))
    assert.deepEqual(calls.archive, [])
  } finally {
    process.env.SUPERVISOR_BACKUP_DIR = previous
  }
})

test('unarchive：默认 dry_run=true；显式 false 才恢复，且只能读备份目录内的文件', async () => {
  const { call, calls, archivedSet } = fixture()
  const out = await call('archive', { dry_run: false })
  assert.equal(archivedSet.size, 3)

  const preview = await call('unarchive', { backup_path: out.backup_path })
  assert.equal(preview.dry_run, true)
  assert.equal(preview.restored.length, 0)
  assert.equal(preview.would_restore.length, 3)
  assert.equal(archivedSet.size, 3)

  const rolled = await call('unarchive', { backup_path: out.backup_path, dry_run: false })
  assert.equal(rolled.restored.length, 3)
  assert.equal(archivedSet.size, 0)
  assert.equal(calls.unarchive.length, 3)

  await assert.rejects(() => call('unarchive', { backup_path: 'C:/Windows/win.ini', dry_run: false }), /backup_path 必须位于/)
})

test('硬编码保护名单包含当前主管会话与 flutter-kit', () => {
  assert.ok(PROTECTED_SESSION_IDS.includes(SUPERVISOR_ID))
  assert.ok(PROTECTED_SESSION_IDS.includes(FLUTTER_ID))
})

test.after(() => { rmSync(backupDir, { recursive: true, force: true }) })
