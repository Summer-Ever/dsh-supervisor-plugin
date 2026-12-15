// 派发辅助纯函数：名称清洗、任务校验、子代理提示词、模型选项与结果格式化。
// 本模块不读写状态、不调用宿主服务，便于单元测试。

const MAX_TASK_CHARS = 12000
const MAX_SUMMARY_CHARS = 6000

/**
 * 把任意文本清洗成合法的子代理名称：小写字母/数字/连字符，最长 32，首字符必须是字母。
 * 清洗后不合法时使用 fallback（fallback 也不合法则使用 worker）。
 * @param {unknown} raw
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizeName(raw, fallback = 'worker') {
  const clean = (value) =>
    String(value ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
  let name = clean(raw)
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) name = clean(fallback)
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) name = 'worker'
  return name
}

/**
 * 校验并归一化任务文本。
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeTask(raw) {
  const task = String(raw ?? '').trim()
  if (!task) throw new Error('task 不能为空')
  if (task.length > MAX_TASK_CHARS) throw new Error(`task 过长（最多 ${MAX_TASK_CHARS} 字）`)
  return task
}

/**
 * 构造子代理的初始任务提示词，附带汇报契约。
 * @param {string} task
 * @returns {string}
 */
export function buildChildPrompt(task) {
  return [
    '<supervisor-task>',
    task,
    '</supervisor-task>',
    '',
    '## 子代理汇报契约',
    '你是主管派发的执行会话，只负责本任务。',
    '1. 开始前确认目标、输入与验收标准；不要调用 supervisor_dispatch 再向下派发。',
    '2. 完成、失败、受阻或需要授权时，立即调用 supervisor_report 汇报（outcome = running / resumed / stalled / done / blocked / need-approval），不要等轮末。',
    '硬性要求：完成 supervisor_report 后立即结束本轮，不要再输出任何总结、复述或补充说明；除 supervisor_report 外不要再调用其他工具。',
    '3. 汇报与最终答复都要给出结论、实际改动/命令与验证证据，并明确未验证项。',
  ].join('\n')
}

/**
 * 仅当参数足够明确时才生成子代理模型选项。
 * - provider + model 同时存在：直接使用；
 * - 只有 model：继承 parent.options.provider；
 * - 仅指定思考档时复用父模型和供应商，否则由宿主继承。
 * @param {{provider?: string, model?: string, reasoning_effort?: string}} args
 * @param {{options?: {provider?: string, model?: string}}} parent
 * @returns {{provider: string, model: string, reasoningEffort?: string} | undefined}
 */
export function agentOptionsFromArgs(args = {}, parent = undefined) {
  const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
  const model = typeof args.model === 'string' ? args.model.trim() : ''
  const reasoningEffort = typeof args.reasoning_effort === 'string' ? args.reasoning_effort.trim() : ''
  if (!model) {
    const inherited = parent?.options
    if (!provider && reasoningEffort && inherited?.model && inherited?.provider) {
      return { provider: inherited.provider, model: inherited.model, reasoningEffort }
    }
    return undefined
  }
  if (provider) {
    return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
  }
  const inherited = typeof parent?.options?.provider === 'string' ? parent.options.provider.trim() : ''
  if (!inherited) return undefined
  return reasoningEffort ? { provider: inherited, model, reasoningEffort } : { provider: inherited, model }
}

/**
 * 把 startActivation 的结果转成可落库、可回调的摘要。
 * @param {{childId?: string, task?: string, result?: {output?: Array<{type?: string, text?: string}>, structured?: unknown, stopReason?: string}}} input
 * @returns {{status: 'done'|'failed'|'aborted', stopReason: string, summary: string}}
 */
export function formatActivationResult({ childId = '', task = '', result = undefined } = {}) {
  const output = Array.isArray(result?.output) ? result.output : []
  const texts = []
  for (const block of output) {
    if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
  }
  let summary = texts.join('\n')
  if (result?.structured !== undefined) {
    let structured = ''
    try {
      structured = JSON.stringify(result.structured)
    } catch {
      structured = String(result.structured)
    }
    if (structured) summary = summary ? `${summary}\n${structured}` : structured
  }
  // 宿主未返回结束原因时不得默认当成完成：记 unknown + failed，并在摘要末尾追加固定提示行（不改动正文语义）。
  const STOP_REASON_MISSING_NOTICE = '\n[stopReason 缺失：宿主未返回结束原因，按失败处理]'
  const missingStopReason = !(typeof result?.stopReason === 'string' && result.stopReason)
  summary = summary.slice(0, missingStopReason ? Math.max(0, MAX_SUMMARY_CHARS - STOP_REASON_MISSING_NOTICE.length) : MAX_SUMMARY_CHARS)
  const stopReason = missingStopReason ? 'unknown' : result.stopReason
  const status = stopReason === 'completed' ? 'done' : stopReason === 'aborted' ? 'aborted' : 'failed'
  if (missingStopReason) summary += STOP_REASON_MISSING_NOTICE
  return { status, stopReason, summary }
}
