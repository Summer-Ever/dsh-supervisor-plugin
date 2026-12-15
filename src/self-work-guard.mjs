// 主管自干护栏：统计“同一回合内主管直接命中的不同文件路径”，超过阈值后强制提示。
//
// 计数口径
//  - 只统计主管会话（registry 里 supervisor === true）的文件写入类工具调用，子代理会话一律忽略；
//  - 工具名见 FILE_MUTATION_TOOLS（write / edit / apply_patch / str_replace_editor 及常见别名），
//    路径取自 file_path / path 参数；apply_patch 从补丁头（*** Add|Update|Delete File: / *** Move to:）解析；
//  - 按规范化后的路径去重：同一文件重复编辑只算 1 个（Windows 下大小写不敏感）；
//  - 第 3 个不同文件起触发（阈值 SUPERVISOR_SELF_WORK_LIMIT，默认 2）。
//
// 回合边界（按可靠性从高到低）
//  1. session/event 的 turn/start：显式清零；
//  2. session/event 的 tool/call 自带 turn：turn 变化即视作新回合（即使漏掉 turn/start 也不会串回合）；
//  3. 两者都拿不到 turn 时退化为“同一主管会话内 10 分钟滑动窗口”
//     （SUPERVISOR_SELF_WORK_WINDOW_MS，默认 600000ms）——只在事件流缺 turn 字段时生效。
//
// 状态落在 STATE_ROOT/self-work.json（tmp + rename 原子写，复用 store.writeJson），按会话 id 存；
// 文件里记录进程标识，DSH 重启后旧进程的计数一律作废，避免重启后误报。
//
// 提示时机：系统提示每步重算，触发后该回合 remaining steps 都带 ⚠ 段；一次性 notice 每回合只投递一次。
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { STATE_ROOT, loadRegistry, readJsonCached, writeJson } from './store.mjs'

export const SELF_WORK_FILE = () => path.join(STATE_ROOT, 'self-work.json')
export const DEFAULT_SELF_WORK_LIMIT = 2
export const DEFAULT_SELF_WORK_WINDOW_MS = 10 * 60 * 1000
/** 硬上限：环境变量只能把阈值调小/小幅调大，绝不能把护栏调成“无限”。 */
export const MAX_SELF_WORK_LIMIT = 5
export const MAX_SELF_WORK_WINDOW_MS = 24 * 60 * 60 * 1000
export const MAX_TRACKED_SESSIONS = 200
export const SELF_WORK_STATE_TTL_MS = 24 * 60 * 60 * 1000

/** 文件写入类工具名：DSH 自带的 write/edit/apply_patch/str_replace_editor + 常见别名。 */
export const FILE_MUTATION_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'write_file',
  'edit_file',
  'multi_edit',
  'create_file',
  'replace_file',
  'patch_file',
  'delete_file',
  'rename_file',
  'move_file',
  'notebook_edit',
])

/**
 * 可改文件的“执行类”工具：pwsh/bash/run_code/cua 等无法从参数里可靠解析目标文件，
 * 但它们确实能改文件，因此按工具名逐次计数（每次调用记 1 个单位）。
 */
export const SHELL_MUTATION_TOOLS = new Set([
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'powershell',
  'shell',
  'terminal',
  'run_terminal_cmd',
  'run_command',
  'execute_command',
  'exec',
  'run_code',
  'cua_run_code',
  'cua',
])

/** apply_patch 的补丁头（与 @deepseek-ai/dsh-fs-patch 的 parse.ts 保持一致）。 */
const PATCH_MARKERS = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ']

// 进程身份：同一进程内稳定；DSH 重启后必然不同，旧计数因此自动作废（不误报）。
const PROCESS_STAMP = `${process.pid}@${Math.round(Date.now() - process.uptime() * 1000)}`

export function selfWorkLimit() {
  const value = Number(process.env.SUPERVISOR_SELF_WORK_LIMIT)
  if (!Number.isInteger(value) || value < 1) return DEFAULT_SELF_WORK_LIMIT
  // 硬上限：环境变量不得把护栏调成“无限”，超过 MAX_SELF_WORK_LIMIT 一律截断。
  return Math.min(value, MAX_SELF_WORK_LIMIT)
}

export function selfWorkWindowMs() {
  const value = Number(process.env.SUPERVISOR_SELF_WORK_WINDOW_MS)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_SELF_WORK_WINDOW_MS
  return Math.min(value, MAX_SELF_WORK_WINDOW_MS)
}

/** 回合键：有可靠 turn 就用 turn；拿不到 turn 时才退化为滑动窗口桶。 */
export function turnKeyOf(turn, now = Date.now()) {
  const value = Number(turn)
  if (Number.isFinite(value) && value >= 0) return `turn:${Math.trunc(value)}`
  return `window:${Math.floor(now / selfWorkWindowMs())}`
}

/** 去重用的规范化路径：绝对化 + Windows 大小写折叠；展示仍用原始路径。 */
export function pathKey(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  let resolved = text
  try {
    resolved = path.resolve(text)
  } catch {
    resolved = text
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function emptyState(now) {
  return { version: 1, process: PROCESS_STAMP, updatedAt: now, sessions: {} }
}

function loadState(now = Date.now()) {
  const raw = readJsonCached(SELF_WORK_FILE(), null)
  if (!raw || typeof raw !== 'object' || raw.process !== PROCESS_STAMP) return emptyState(now)
  if (!raw.sessions || typeof raw.sessions !== 'object') return emptyState(now)
  return raw
}

function saveState(state, now = Date.now()) {
  const cutoff = now - SELF_WORK_STATE_TTL_MS
  const rows = Object.values(state.sessions)
    .filter(row => row && typeof row === 'object' && Number(row.updatedAt) >= cutoff)
    .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
    .slice(0, MAX_TRACKED_SESSIONS)
  const sessions = {}
  for (const row of rows) sessions[String(row.sessionId)] = row
  writeJson(SELF_WORK_FILE(), { version: 1, process: PROCESS_STAMP, updatedAt: now, sessions })
}

function newRecord(sessionId, turnKey, turn, now) {
  const value = Number(turn)
  return {
    sessionId,
    turnKey,
    turn: Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null,
    startedAt: now,
    updatedAt: now,
    paths: [],
    keys: [],
    noticeTurnKey: '',
    notifiedAt: 0,
  }
}

function warn(ctx, error) {
  ctx?.logger?.warn?.(`dsh-supervisor: 自干护栏失败：${error?.message ?? String(error)}`)
}

/**
 * 调用者身份三态判定：supervisor / subordinate / unknown。
 * 登记表读不出来（损坏、权限、异常）时一律 unknown，绝不猜成主管，也绝不猜成子代理。
 */
export function callerIdentity(sessionId) {
  const id = String(sessionId ?? '')
  if (!id) return { identity: 'unknown', reason: 'no-session-id' }
  let row
  try {
    row = loadRegistry()?.sessions?.[id]
  } catch (error) {
    return { identity: 'unknown', reason: `registry-unreadable: ${error?.message ?? error}` }
  }
  if (!row || typeof row !== 'object') return { identity: 'unknown', reason: 'not-in-registry' }
  if (row.supervisor === true && row.enabled !== false) return { identity: 'supervisor', reason: 'registry.supervisor' }
  if (row.supervisor === true) return { identity: 'unknown', reason: 'supervisor-disabled' }
  return { identity: 'subordinate', reason: 'registry-not-supervisor' }
}

/**
 * 管理类 supervisor_* 工具的调用者鉴权（fail-closed，无默认放行分支）：
 *  - supervisor（登记表 supervisor===true 且未停用）→ allow；
 *  - subordinate / unknown（未登记、无 id、登记表读不出、主管已停用）→ 一律 deny。
 * 只有 identity === 'supervisor' 这一个分支会放行，其余全部拒绝。
 */
export function supervisorToolVerdict({ sessionId, tool } = {}) {
  const { identity, reason } = callerIdentity(sessionId)
  if (identity === 'supervisor') return { decision: 'allow', identity, reason, tool: String(tool ?? '') }
  return { decision: 'deny', identity, reason, tool: String(tool ?? '') }
}

/** 只在主管会话上计数：子代理会话（含执行子代理）不受影响；身份不可判定时同样不计数。 */
export function isSupervisorSession(sessionId) {
  return callerIdentity(sessionId).identity === 'supervisor'
}

/**
 * 「主管不得自己干活」的判定（纯函数，不依赖 index.js 接线）：
 *  - supervisor + 实施类工具（写文件 / shell 执行类）→ block；
 *  - subordinate → allow（执行子代理必须能干活）；
 *  - unknown（登记表读不出、会话未登记）→ allow（保守放行）：护栏只针对已确认的主管会话，
 *    误拦非主管会话会直接打断子代理与普通会话的实施，代价高于漏拦一次已登记的主管自干
 *    （后者仍有 selfWorkWarning 系统提示与 notice 兜底）。
 */
export function selfWorkVerdict({ sessionId, tool, args, now = Date.now() } = {}) {
  const name = String(tool ?? '')
  const { identity, reason } = callerIdentity(sessionId)
  if (identity !== 'supervisor') return { decision: 'allow', identity, reason }
  const isFileTool = FILE_MUTATION_TOOLS.has(name)
  const isShellTool = SHELL_MUTATION_TOOLS.has(name)
  if (!isFileTool && !isShellTool) return { decision: 'allow', identity, reason: 'not-implementation-tool' }
  if (isFileTool && !pathsOfToolCall(name, args).length) return { decision: 'allow', identity, reason: 'no-path' }
  const counted = recordFileEdit({ sessionId, tool: name, args, now })
  return { decision: 'block', identity, reason: `supervisor-self-work(${name})`, count: counted.count, files: counted.files }
}

/** 解析 tool/call 的 arguments（DSH 里是模型产出的原始 JSON 字符串）。 */
export function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function patchPaths(input) {
  const out = []
  for (const line of String(input ?? '').split(/\r?\n/)) {
    for (const marker of PATCH_MARKERS) {
      if (!line.startsWith(marker)) continue
      const value = line.slice(marker.length).trim()
      if (value) out.push(value)
      break
    }
  }
  return [...new Set(out)]
}

/** 一次工具调用命中的文件路径；非写入类工具返回空数组。 */
export function pathsOfToolCall(tool, args) {
  const name = String(tool ?? '')
  if (!FILE_MUTATION_TOOLS.has(name)) return []
  const values = []
  const push = value => {
    const text = String(value ?? '').trim()
    if (text) values.push(text)
  }
  switch (name) {
    case 'apply_patch':
      for (const file of patchPaths(args?.input)) push(file)
      break
    case 'str_replace_editor':
      // view 是只读命令，不计数。
      if (args?.command !== 'view') push(args?.path)
      break
    case 'multi_edit':
      if (Array.isArray(args?.edits)) args.edits.forEach(edit => push(edit?.file_path ?? edit?.path))
      else push(args?.file_path ?? args?.path)
      break
    case 'rename_file':
    case 'move_file':
      push(args?.from ?? args?.source ?? args?.old_path)
      push(args?.to ?? args?.destination ?? args?.new_path)
      break
    default:
      push(args?.file_path ?? args?.path)
      break
  }
  return [...new Set(values)]
}

/** 回合开始：清零该会话的路径集合。turn 缺失时沿用已有 turn 键，避免降级成窗口桶。 */
export function beginTurn(sessionId, turn, now = Date.now()) {
  const id = String(sessionId ?? '')
  if (!id) return null
  const state = loadState(now)
  const prev = state.sessions[id]
  const key = turnKeyOf(turn, now)
  const unknownTurn = turn === undefined || turn === null
  const keepKey = unknownTurn && typeof prev?.turnKey === 'string' && prev.turnKey.startsWith('turn:')
    ? prev.turnKey
    : key
  if (prev && prev.turnKey === keepKey) return prev
  const record = newRecord(id, keepKey, unknownTurn ? prev?.turn : turn, now)
  state.sessions[id] = record
  saveState(state, now)
  return record
}

/**
 * 记录一次文件写入类工具调用。
 * @returns {{counted:boolean,reason?:string,tool?:string,count:number,triggered:boolean,newlyTriggered:boolean,turnKey?:string,files?:string[]}}
 */
export function recordFileEdit({ sessionId, tool, args, turn, now = Date.now() }) {
  const id = String(sessionId ?? '')
  const name = String(tool ?? '')
  if (!id) return { counted: false, reason: 'no-session', count: 0, triggered: false, newlyTriggered: false }
  const isFileTool = FILE_MUTATION_TOOLS.has(name)
  const isShellTool = SHELL_MUTATION_TOOLS.has(name)
  if (!isFileTool && !isShellTool) return { counted: false, reason: 'not-mutation', tool: name, count: 0, triggered: false, newlyTriggered: false }
  const state = loadState(now)
  const turnKey = turnKeyOf(turn, now)
  let record = state.sessions[id]
  if (!record || record.turnKey !== turnKey) {
    record = newRecord(id, turnKey, turn, now)
    state.sessions[id] = record
  }
  if (!Array.isArray(record.paths)) record.paths = []
  if (!Array.isArray(record.keys)) record.keys = record.paths.map(pathKey)
  const before = record.keys.length
  /** 本次调用要记的单位：文件工具按路径去重；shell 类工具每次调用记 1 个单位（有显式路径参数时按路径）。 */
  let units = []
  if (isFileTool) {
    units = pathsOfToolCall(name, args).map(file => ({ key: pathKey(file), label: file }))
    if (!units.length) return { counted: false, reason: 'no-path', tool: name, count: 0, triggered: false, newlyTriggered: false }
  } else {
    const explicit = [args?.file_path, args?.path].map(v => String(v ?? '').trim()).filter(Boolean)
    if (explicit.length) units = explicit.map(file => ({ key: pathKey(file), label: file }))
    else {
      record.shellCalls = Number(record.shellCalls || 0) + 1
      units = [{ key: `shell:${name}#${record.shellCalls}`, label: `${name} 调用 #${record.shellCalls}` }]
    }
  }
  for (const unit of units) {
    if (!unit.key || record.keys.includes(unit.key)) continue
    record.keys.push(unit.key)
    record.paths.push(unit.label)
  }
  record.updatedAt = now
  saveState(state, now)
  const count = record.paths.length
  const triggered = count > selfWorkLimit()
  return {
    counted: count > before,
    tool: name,
    count,
    triggered,
    newlyTriggered: triggered && before <= selfWorkLimit(),
    turnKey,
    files: record.paths.slice(),
  }
}

/** 系统提示尾部追加的强制提示；未超阈值、跨回合成旧时返回 ''。 */
export function selfWorkWarning(sessionId, now = Date.now()) {
  const id = String(sessionId ?? '')
  if (!id) return ''
  const record = loadState(now).sessions[id]
  if (!record || !Array.isArray(record.paths) || record.paths.length <= selfWorkLimit()) return ''
  if (now - Number(record.updatedAt || 0) > selfWorkWindowMs()) return ''
  return renderSelfWorkWarning(record)
}

/** 一次性 notice 的文本；同一回合只返回一次。 */
export function takeSelfWorkNotice(sessionId, now = Date.now()) {
  const id = String(sessionId ?? '')
  if (!id) return ''
  const state = loadState(now)
  const record = state.sessions[id]
  if (!record || !Array.isArray(record.paths) || record.paths.length <= selfWorkLimit()) return ''
  if (record.noticeTurnKey === record.turnKey) return ''
  record.noticeTurnKey = record.turnKey
  record.notifiedAt = now
  record.updatedAt = now
  saveState(state, now)
  return renderSelfWorkNotice(record)
}

export function renderSelfWorkWarning(record) {
  const files = (record?.paths || []).map(file => `- ${file}`).join('\n')
  return [
    `⚠ 强制提示：本回合主管已直接编辑 ${(record?.paths || []).length} 个文件（>${selfWorkLimit()}），违反“主管不得自干”铁律。立即停止实施，把剩余改动整理成计划 supervisor_dispatch 给执行子代理；已改内容在汇报中如实说明。`,
    '',
    '## 本回合已直接编辑的文件',
    files,
  ].join('\n')
}

export function renderSelfWorkNotice(record) {
  return `⚠ 强制提示：本回合主管已直接编辑 ${(record?.paths || []).length} 个文件（>${selfWorkLimit()}），违反“主管不得自干”铁律。立即停止实施，把剩余改动整理成计划 supervisor_dispatch 给执行子代理；已改内容在汇报中如实说明。`
}

/** 一次性 notice 消息（与 Jin-Ultra 的 agent.inject 同形：user 角色 + notice 来源）。 */
export function createSelfWorkNoticeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'supervisor-self-work', form: 'notice', summary: '主管单回合直接编辑文件超过 2 个' },
  }
}

function emitSelfWorkNotice(ctx, sessionId, now = Date.now()) {
  const text = takeSelfWorkNotice(sessionId, now)
  if (!text) return false
  try {
    const agent = ctx?.agents?.get?.(sessionId)
    if (typeof agent?.inject !== 'function') return false
    agent.inject(createSelfWorkNoticeMessage(text))
    return true
  } catch (error) {
    warn(ctx, error)
    return false
  }
}

/** 处理一条 session/event；只在主管会话上生效。返回计数/触发结果，便于测试。 */
export function handleSessionEvent(ctx, session, event, now = Date.now()) {
  const sessionId = String(session?.id ?? '')
  if (!sessionId || !isSupervisorSession(sessionId)) return null
  const type = String(event?.type ?? '')
  const data = event?.data || {}
  if (type === 'turn/start') return { type, record: beginTurn(sessionId, data.turn, now) }
  // 真实用户消息（source.kind === 'user'）同样开启新回合；agent.inject 注入的上下文不算。
  if (type === 'user/message') return { type, record: data?.source?.kind === 'user' ? beginTurn(sessionId, undefined, now) : null }
  if (type === 'tool/call') {
    const result = recordFileEdit({ sessionId, tool: data.name, args: parseToolArguments(data.arguments), turn: data.turn, now })
    if (result.newlyTriggered) emitSelfWorkNotice(ctx, sessionId, now)
    return { type, ...result }
  }
  return null
}

/**
 * 安装 session/event 监听。事件流是 DSH 的 session/event（turn/start、user/message、tool/call），
 * 用 registry 的 supervisor 标记把子代理会话排除在外。返回 disposer（Cordis 的 ctx.on 本身也会随作用域回收）。
 */
/**
 * 护栏安装状态：注册失败不能只 warn 到日志，必须能在主管上下文里明示“护栏未生效”。
 */
const GUARD_STATUS = { installed: false, error: '尚未安装' }

export function selfWorkGuardStatus() {
  return { installed: GUARD_STATUS.installed, error: GUARD_STATUS.error }
}

/** 主管系统提示里追加的“护栏未生效”告警；已生效返回 ''。 */
export function selfWorkGuardWarning() {
  if (GUARD_STATUS.installed) return ''
  return `⚠ 自干护栏未生效：${GUARD_STATUS.error || '未知原因'}。本会话的主管自干计数不可信，请在修复前不要直接编辑文件，改用 supervisor_dispatch 派工。`
}

export function installSelfWorkGuard(ctx) {
  if (!ctx || typeof ctx.on !== 'function') {
    GUARD_STATUS.installed = false
    GUARD_STATUS.error = 'ctx.on 不可用'
    return () => {}
  }
  let off
  try {
    off = ctx.on('session/event', (session, event) => {
      try {
        handleSessionEvent(ctx, session, event)
      } catch (error) {
        warn(ctx, error)
      }
    })
  } catch (error) {
    GUARD_STATUS.installed = false
    GUARD_STATUS.error = String(error?.message ?? error)
    warn(ctx, error)
    return () => {}
  }
  GUARD_STATUS.installed = true
  GUARD_STATUS.error = ''
  return typeof off === 'function' ? off : () => {}
}
