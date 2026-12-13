// 真实数据 dry_run：用本机 supervisor 下属记录（真实 sessionId / name / status）驱动
// 真实工具路径（index.js → src/archive.mjs），dry_run=true，不写任何状态。
// 说明：这是离线脚本，ctx.subagents.listDescendants 由磁盘上的真实下属记录重建，
// 不是宿主进程内的实时 catalog；archivedSessionIds 无法离线读取，按空集处理。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
process.env.SUPERVISOR_BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-real-dry-'))
process.env.SUPERVISOR_HOME = fs.mkdtempSync(path.join(here, 'sandbox-real-'))

const { apply } = await import('../index.js')

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const ROOT_ID = 'session-3f9bfb92-939d-4233-a8c5-294cca917633'
const CALLER_ID = process.env.DSH_SESSION_ID || '5d128204-cc5a-4d2e-bbc6-83a6da863f45'
const dir = path.join(DSH_HOME, 'supervisor', 'subordinates')

const records = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map((f) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { return null }
}).filter(Boolean)

// 真实存活集合：磁盘状态仍是 running/starting 的 + 本会话实测 list_agents 报告 running 的两个。
const liveIds = new Set([CALLER_ID, '409ec235-403e-4473-9f7f-ad54e077cdca'])
for (const r of records) if (['running', 'starting'].includes(String(r.status))) liveIds.add(String(r.sessionId))

const rows = records.map(r => ({
  kind: 'child',
  id: String(r.sessionId),
  parentId: ROOT_ID,
  depth: 1,
  path: String(r.name || r.sessionId),
  label: String(r.title || r.name || ''),
  mode: 'continuable',
  hasChildren: false,
  activity: liveIds.has(String(r.sessionId)) ? 'running' : 'inactive',
}))

const registryCalls = []
const registry = {
  archivedSessionIds: [],
  async archiveSession(id) { registryCalls.push(['archive', String(id)]); throw Error('dry_run 不应调用 archiveSession') },
  async unarchiveSession(id) { registryCalls.push(['unarchive', String(id)]) },
}

const tools = {}
const ctx = {
  inject(_, use) { use(ctx) },
  on() {}, effect() {},
  logger: { warn() {}, info() {} },
  tools: { register(t) { tools[t.name] = t } },
  systemPrompt: { section() {} },
  get(name) {
    if (name === 'sessions') return { get: id => (liveIds.has(String(id)) ? { id } : undefined) }
    if (name === 'workspaceRegistry') return registry
    return undefined
  },
  agents: { get: id => (liveIds.has(String(id)) ? { status: 'running' } : undefined) },
  subagents: { rootOf: () => ({ id: ROOT_ID }), listDescendants: async () => rows },
}
apply(ctx, { watch: false })

const exec = { agent: { session: { id: CALLER_ID } } }
const out = await tools.supervisor_archive.execute({}, exec)
console.log('=== 数据来源')
console.log(JSON.stringify({
  records: records.length,
  rows: rows.length,
  live: [...liveIds],
  bySupervisor: records.reduce((acc, r) => { acc[r.supervisor] = (acc[r.supervisor] || 0) + 1; return acc }, {}),
  byStatus: records.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc }, {}),
  backupDir: process.env.SUPERVISOR_BACKUP_DIR,
  registryCallsDuringDryRun: registryCalls,
}, null, 2))
console.log('=== supervisor_archive(dry_run 默认) 返回')
console.log(JSON.stringify(out, null, 2))

const withPattern = await tools.supervisor_archive.execute({ name_pattern: 'ev' }, exec)
console.log('=== supervisor_archive(name_pattern="ev") 返回')
console.log(JSON.stringify(withPattern, null, 2))

const withLimit = await tools.supervisor_archive.execute({ name_pattern: '^ev0', limit: 3 }, exec)
console.log('=== supervisor_archive(name_pattern="^ev0", limit=3) 返回')
console.log(JSON.stringify(withLimit, null, 2))

// 不留临时目录
for (const dir of [process.env.SUPERVISOR_HOME, process.env.SUPERVISOR_BACKUP_DIR]) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
}
