// Supervisor state layer: registry / active pointer / per-session config / reports.
// Every write is atomic (tmp + rename) so a crashed write never leaves a half file.
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

export const STATE_ROOT = process.env.SUPERVISOR_HOME
  ? path.resolve(process.env.SUPERVISOR_HOME)
  : path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'supervisor')

export const MAX_RULES = 50
export const MAX_RULE_CHARS = 2000
export const MAX_DIRECTIVE_CHARS = 4000
export const MAX_LABEL_CHARS = 40
export const MAX_CHECKS = 500
export const MAX_CHECK_LOG = 500
export const CHECK_OUTCOMES = ['running', 'resumed', 'stalled', 'done']

export const DEFAULT_DIRECTIVE = [
  '你是本会话的主管。你只负责拆解、派发、跟踪、验收和汇总，不得亲自解决具体工作。',
  '',
  '1. 收到用户需求后，必须立即拆解并派发至少一个执行子任务（supervisor_dispatch / supervisor_dispatch_batch），不得先自行实施，也不得只回复计划而不派发。',
  '2. 派发完成后，立即向用户报告已派发的 childId、任务和当前状态，然后等待用户命令；不得连续自行开工，也不得等用户催问才报告。',
  '3. 跟踪：用 supervisor_status 查看下属与检查单；需要时用 supervisor_check_report 逐个回报检查结果（running / resumed / stalled / done）。',
  '4. 汇总：下属汇报后向其确认下一步；全部完成后向用户汇总，并说明哪些结论来自下属、哪些尚未验证。',
  '',
  '写代码、改文件、跑构建测试、资料搜集一律交给执行子代理；主管不得自行解决。',
].join('\n')

// 插件内置强制边界：无论全局/本会话 directive 与规则如何配置，每次注入都会输出。
// 这保证「主管只派发、不自解」写在插件源码里，而不是只靠运行时 supervisor_set_rules。
export const BUILTIN_SUPERVISOR_RULES = [
  '主管收到用户需求后必须立即拆解并派发至少一个执行子任务（supervisor_dispatch / supervisor_dispatch_batch）；不得先自行实施，也不得只回复计划而不派发。',
  '派发完成后立即报告已派发的 childId、任务和当前状态，然后等待用户命令；不得连续自行开工，也不得等用户催问才报告。',
  '主管只负责拆解、派发、跟踪、验收、汇总；写代码、改文件、跑构建测试、资料搜集一律交执行子代理，主管不得自行解决。',
  '主管绝对不允许调用 wait_agent 或任何阻塞式等待；收到子代理结果只靠完成回调/通知推进，等待期间继续做不冲突的验证工作。',
  '主管会话禁用 Jin-Ultra 团队编排（orchestrator_handoff / teamTasks）；派工只走 supervisor_dispatch / supervisor_dispatch_batch，需要并行就分批派发。',
  '主管绝对不允许自己干活：不得写文件、改文件、跑构建/测试/安装、搜集资料或做任何实施性工作；一切实施必须 supervisor_dispatch 给执行子代理，主管只做拆解、派发、跟踪、验收、汇总。连“只改一行”“只是小改动”也必须派发，不存在主管直接编辑文件的例外。',
  '以上为插件内置边界，任何自定义 directive 或全局/本会话规则都不得与之冲突。',
]

const REGISTRY = () => path.join(STATE_ROOT, 'registry.json')
const SETTINGS = () => path.join(STATE_ROOT, 'settings.json')
const ACTIVE = () => path.join(STATE_ROOT, 'active.json')
const SESSIONS = () => path.join(STATE_ROOT, 'sessions')
const REPORTS = () => path.join(STATE_ROOT, 'reports.jsonl')
export const SUBORDINATES_DIR = () => path.join(STATE_ROOT, 'subordinates')

export function safeId(id) {
  const s = String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128)
  return s || '_'
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

// 高频读路径（systemPrompt 每轮构建、supervisor_status、watchdog scan）会重复读同一批 JSON。
// 这里做进程内读缓存：本进程写入时同步刷新缓存（立即可见），外部进程写入靠短 TTL 兜底。
const JSON_CACHE = new Map()
const CACHE_STATS = { hits: 0, misses: 0 }

export function stateCacheTtlMs() {
  const value = Number(process.env.SUPERVISOR_CACHE_TTL_MS)
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 60_000) : 500
}

export function clearStateCache() {
  JSON_CACHE.clear()
}

export function stateCacheStats() {
  return { ...CACHE_STATS, size: JSON_CACHE.size }
}

/** 带 TTL 的 readJson；只在“读-构造-返回”路径使用，调用方不应长期持有返回对象再回写。 */
export function readJsonCached(file, fallback) {
  const now = Date.now()
  const hit = JSON_CACHE.get(file)
  if (hit && now - hit.at < stateCacheTtlMs()) {
    CACHE_STATS.hits += 1
    return hit.value
  }
  CACHE_STATS.misses += 1
  const value = readJson(file, fallback)
  JSON_CACHE.set(file, { at: now, value })
  return value
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2))
  renameSync(tmp, file)
  // 写入即刷新缓存，保证同一进程内紧随其后的读绝不会拿到旧值。
  try {
    JSON_CACHE.set(file, { at: Date.now(), value: structuredClone(value) })
  } catch {
    JSON_CACHE.delete(file)
  }
}

/** 删除一个 JSON 状态文件并同步失效缓存。 */
export function removeJson(file) {
  JSON_CACHE.delete(file)
  try {
    if (existsSync(file)) unlinkSync(file)
  } catch {}
}

export function sessionFile(sessionId) {
  return path.join(SESSIONS(), `${safeId(sessionId)}.json`)
}

export function loadSettings() {
  const raw = readJsonCached(SETTINGS(), {})
  return {
    directive: typeof raw.directive === 'string' && raw.directive ? raw.directive.slice(0, MAX_DIRECTIVE_CHARS) : DEFAULT_DIRECTIVE,
    globalRules: Array.isArray(raw.globalRules) ? raw.globalRules.slice(0, MAX_RULES) : [],
    enabled: raw.enabled !== false,
    updatedAt: Number(raw.updatedAt) || 0,
  }
}

export function saveSettings(patch) {
  const cur = loadSettings()
  const next = {
    directive: typeof patch.directive === 'string' ? patch.directive.slice(0, MAX_DIRECTIVE_CHARS) : cur.directive,
    globalRules: Array.isArray(patch.globalRules)
      ? patch.globalRules.map(r => String(r).slice(0, MAX_RULE_CHARS)).slice(0, MAX_RULES)
      : cur.globalRules,
    enabled: patch.enabled === undefined ? cur.enabled : patch.enabled !== false,
    updatedAt: Date.now(),
  }
  writeJson(SETTINGS(), next)
  return next
}

export function loadRegistry() {
  const raw = readJsonCached(REGISTRY(), { sessions: {} })
  return raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw : { sessions: {} }
}

export function saveRegistry(reg) {
  writeJson(REGISTRY(), reg)
}

export function loadActive() {
  const raw = readJsonCached(ACTIVE(), {})
  return typeof raw.sessionId === 'string' ? raw : { sessionId: '', at: 0 }
}

export function setActive(sessionId) {
  writeJson(ACTIVE(), { sessionId: String(sessionId), at: Date.now() })
}

/** Register (or touch) a session in the registry. `touch` must only be used for real user turns. */
export function registerSession({ sessionId, cwd, title, touch = false }) {
  if (!sessionId) return null
  const reg = loadRegistry()
  const id = String(sessionId)
  const prev = reg.sessions[id] || {}
  reg.sessions[id] = {
    sessionId: id,
    cwd: cwd || prev.cwd || '',
    title: prev.title || title || '',
    createdAt: prev.createdAt || Date.now(),
    updatedAt: Date.now(),
    pinned: prev.pinned === true,
    supervisor: prev.supervisor === true,
    enabled: prev.enabled !== false,
    label: prev.label || '',
  }
  saveRegistry(reg)
  if (touch) setActive(id)
  return reg.sessions[id]
}

export function setSessionFlags(sessionId, patch) {
  const reg = loadRegistry()
  const id = String(sessionId)
  const prev = reg.sessions[id] || { sessionId: id, createdAt: Date.now() }
  reg.sessions[id] = {
    ...prev,
    sessionId: id,
    cwd: prev.cwd || '',
    title: prev.title || '',
    updatedAt: Date.now(),
    pinned: patch.pinned === undefined ? prev.pinned === true : patch.pinned === true,
    supervisor: patch.supervisor === undefined ? prev.supervisor === true : patch.supervisor === true,
    enabled: patch.enabled === undefined ? prev.enabled !== false : patch.enabled !== false,
    label: patch.label === undefined ? prev.label || '' : String(patch.label).slice(0, MAX_LABEL_CHARS),
  }
  saveRegistry(reg)
  return reg.sessions[id]
}

export function removeSession(sessionId) {
  const reg = loadRegistry()
  const id = String(sessionId)
  const existed = Boolean(reg.sessions[id])
  delete reg.sessions[id]
  saveRegistry(reg)
  try {
    const f = sessionFile(id)
    if (existsSync(f)) writeJson(f, { sessionId: id, removedAt: Date.now() })
  } catch {}
  return existed
}

// 只裁剪历史；未逐张回报的检查单不得被数量上限吞掉。
function retainChecks(checks) {
  const cutoff = checks.length - MAX_CHECKS
  return checks.filter((ticket, i) => !ticket.resolvedAt || i >= cutoff)
}

export function loadSessionConfig(sessionId) {
  const id = String(sessionId)
  const raw = readJsonCached(sessionFile(id), null)
  const base = {
    sessionId: id,
    supervisor: false,
    enabled: true,
    pinned: false,
    label: '',
    rules: [],
    checks: [],
    checkLog: [],
  }
  if (!raw || typeof raw !== 'object') return base
  return {
    ...base,
    ...raw,
    sessionId: id,
    rules: Array.isArray(raw.rules) ? raw.rules.slice(0, MAX_RULES) : [],
    checks: Array.isArray(raw.checks) ? retainChecks(raw.checks) : [],
    checkLog: Array.isArray(raw.checkLog) ? raw.checkLog.slice(-MAX_CHECK_LOG) : [],
  }
}

export function saveSessionConfig(cfg) {
  const next = {
    ...cfg,
    sessionId: String(cfg.sessionId),
    rules: (cfg.rules || []).map(r => String(r).slice(0, MAX_RULE_CHARS)).slice(0, MAX_RULES),
    checks: retainChecks(cfg.checks || []),
    checkLog: (cfg.checkLog || []).slice(-MAX_CHECK_LOG),
    updatedAt: Date.now(),
  }
  writeJson(sessionFile(next.sessionId), next)
  return next
}

export function overview() {
  const reg = loadRegistry()
  const rows = Object.values(reg.sessions || {})
  rows.sort((a, b) => {
    const pin = Number(b.pinned === true) - Number(a.pinned === true)
    if (pin) return pin
    const sup = Number(b.supervisor === true) - Number(a.supervisor === true)
    if (sup) return sup
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
  })
  return rows.slice(0, 100)
}

export function appendReport(record) {
  const line = JSON.stringify({
    at: Date.now(),
    ...record,
  })
  ensureDir(STATE_ROOT)
  try {
    writeFileSync(REPORTS(), `${line}\n`, { flag: 'a' })
  } catch {}
  return line
}

export function listReports(limit = 50) {
  try {
    const text = readFileSync(REPORTS(), 'utf8')
    return text
      .split('\n')
      .filter(Boolean)
      .slice(-limit)
      .map(l => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

export function listSessionConfigs() {
  try {
    return readdirSync(SESSIONS())
      .filter(f => f.endsWith('.json'))
      .map(f => readJsonCached(path.join(SESSIONS(), f), null))
      .filter(Boolean)
  } catch {
    return []
  }
}

export function renderInjection(settings, cfg) {
  const rules = settings?.globalRules || []
  const local = cfg?.rules || []
  const out = ['<supervisor-session>']
  out.push('## 主管指令')
  out.push(cfg?.directive || settings?.directive || DEFAULT_DIRECTIVE)
  out.push('')
  out.push('## 主管职责边界（插件内置，强制）')
  out.push(...BUILTIN_SUPERVISOR_RULES.map((rule) => `- ${rule}`))
  if (rules.length) {
    out.push('')
    out.push('## 全局主管规则')
    rules.forEach((r, i) => out.push(`${i + 1}. ${r}`))
  }
  if (local.length) {
    out.push('')
    out.push('## 本会话规则')
    local.forEach((r, i) => out.push(`${i + 1}. ${r}`))
  }
  out.push('')
  out.push('## 记忆写入规则')
  out.push('- 需要长期生效的条目用 supervisor_set_rules 写入「全局主管规则」；只对本会话有效的写入「本会话规则」。')
  out.push('- 绝不把密钥、令牌、口令写进主管指令或任何规则。')
  out.push('</supervisor-session>')
  return out.join('\n')
}

export function newCheckId() {
  return `chk-${randomUUID().slice(0, 8)}`
}
