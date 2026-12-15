// 启动自检：宿主（DSH）升级可能移除/改名插件依赖的内部服务，而插件 engines 只有
// >=0.3.0-rc.1、没有 peerDependencies，安装期拦不住。这里在 apply 入口做一次**只读**探测，
// 缺失只打 warn，绝不抛错——避免升级后整个插件因一处缺失而消失。
//
// 服务名从代码反查（不是照抄审计报告）：
//   index.js:24           export const inject = ['tools', 'agents', 'subagents']
//   index.js:603/611      ctx.inject(['systemPrompt']) / ctx.inject(['tools'])
//   index.js:459,470,552  service('sessions' | 'workspaceRegistry')（ctx.get 或同名属性）
//   src/inbox.mjs:28      ctx.agents.get
//   src/routes.mjs:224    ctx.agents.get / ctx.agents.list
//   src/runtime.mjs:495   ctx.subagents.list（call 绑定）
//   src/runtime.mjs:593   ctx.subagents.startActivation
//   archive.mjs:4         ctx.workspaceRegistry.archiveSession / unarchiveSession

/** 强依赖：缺失即核心功能（派工/回调/工具注册）不可用。 */
export const REQUIRED_SERVICES = ['tools', 'agents', 'subagents']
/** 强依赖上的成员：服务存在但成员被改名同样属于破坏性变更。 */
export const REQUIRED_MEMBERS = [
  { service: 'tools', member: 'register' },
  { service: 'agents', member: 'get' },
  { service: 'subagents', member: 'list' },
  { service: 'subagents', member: 'startActivation' },
]
/** 弱依赖：只在对应工具被调用时需要，缺失只影响单个工具。 */
export const OPTIONAL_SERVICES = [
  { name: 'sessions', usedBy: 'supervisor_status 判活' },
  { name: 'systemPrompt', usedBy: '主管协议注入' },
  { name: 'workspaceRegistry', usedBy: 'supervisor_archive / supervisor_unarchive_v2' },
]
export const OPTIONAL_MEMBERS = [
  { service: 'workspaceRegistry', member: 'archiveSession', usedBy: 'supervisor_archive' },
  { service: 'workspaceRegistry', member: 'unarchiveSession', usedBy: 'supervisor_unarchive' },
  { service: 'subagents', member: 'rootOf', usedBy: 'supervisor_archive 子树解析' },
  { service: 'subagents', member: 'listDescendants', usedBy: 'supervisor_archive 子树解析' },
]

function resolveService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const value = ctx.get(name)
      if (value) return value
    }
  } catch { /* 服务未挂载或 get 抛错 */ }
  try { return ctx?.[name] } catch { return undefined }
}

/**
 * 只读探测宿主服务；返回 { ok, missing, warnings, checked }，永不抛错。
 * @param {object} ctx Cordis 插件上下文（或测试桩）
 */
export function selfCheck(ctx) {
  const checked = []
  const missing = []
  const warnings = []
  const names = [...new Set([...REQUIRED_SERVICES, ...OPTIONAL_SERVICES.map(s => s.name)])]
  const resolved = new Map()
  for (const name of names) {
    const value = resolveService(ctx, name)
    resolved.set(name, value)
    checked.push(name)
    if (value === null || value === undefined) missing.push(name)
  }
  const absentRequired = REQUIRED_SERVICES.filter(name => missing.includes(name))
  const absentOptional = OPTIONAL_SERVICES.filter(item => missing.includes(item.name))
  if (absentRequired.length) {
    warnings.push(`缺少宿主内部服务 ${absentRequired.join(', ')}（派工/回调/工具注册将不可用）`)
  }
  if (absentOptional.length) {
    warnings.push(`缺少宿主内部服务 ${absentOptional.map(item => `${item.name}（${item.usedBy}）`).join(', ')}`)
  }
  const memberGaps = []
  for (const item of [...REQUIRED_MEMBERS, ...OPTIONAL_MEMBERS]) {
    const service = resolved.get(item.service)
    if (!service) continue
    const has = typeof service[item.member] === 'function'
    checked.push(`${item.service}.${item.member}`)
    if (!has) memberGaps.push(`${item.service}.${item.member}${item.usedBy ? `（${item.usedBy}）` : ''}`)
  }
  if (memberGaps.length) warnings.push(`宿主内部服务成员缺失或改名：${memberGaps.join(', ')}`)
  return { ok: warnings.length === 0, missing, memberGaps, warnings, checked }
}

/** 在 apply 入口调用：任何异常都吞掉，只打一条 warn；返回 selfCheck 结果便于测试。 */
export function runStartupCheck(ctx, log = ctx?.logger) {
  try {
    const report = selfCheck(ctx)
    if (!report.ok) {
      log?.warn?.(`dsh-supervisor: 启动自检发现宿主兼容性变化 —— ${report.warnings.join('；')}。插件已继续加载；若相关工具报错，请检查 DSH 版本是否仍提供上述内部服务。`)
    }
    return report
  } catch (error) {
    try { log?.warn?.(`dsh-supervisor: 启动自检本身失败（不影响加载）：${error?.message || error}`) } catch { /* 忽略 */ }
    return { ok: false, missing: [], memberGaps: [], warnings: [`selfCheck threw: ${error?.message || error}`], checked: [] }
  }
}
