// 回调投递：把主管消息送进目标 Agent 的收件箱，兼容 bare Agent 与 { agent } 包装。
import { focusText, excerpt } from './focus.mjs'
import { randomUUID } from 'node:crypto'

/**
 * 生成一条 host 侧用户消息。
 *
 * `source.kind` 自 2026-12-12 起改为 `'supervisor-callback'`（此前是 `'user'`）：
 * 客户端半插件 `dsh-supervisor-envelope` 靠它把回执从聊天流里摘掉并改成小信封。
 * 回执正文保留原摘要上限，补充细节和建议作为独立段落。
 * @param {string} text
 * @returns {{id: string, role: 'user', content: Array<{type: 'text', text: string}>, source: {kind: 'supervisor-callback'}}}
 */
export function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source: { kind: 'supervisor-callback' },
  }
}

/**
 * 把文本投递给指定会话。running 时优先 steer；否则 followup；最后尝试 inject。
 * 任何异常都吞掉并返回 false，避免观察者/回调链打断宿主。
 * @param {any} ctx
 * @param {string} sessionId
 * @param {string} text
 * @returns {boolean|Promise<boolean>}
 */
export function deliverToAgent(ctx, sessionId, text, quiet = false) {
  try {
    const found = ctx?.agents?.get?.(String(sessionId))
    const agent = found?.agent ?? found
    if (!agent) return false
    const message = makeUserMessage(text)
    const send = !quiet && agent.status === 'running' && typeof agent.steer === 'function' ? agent.steer : agent.followup ?? agent.inject ?? agent.steer
    if (typeof send !== 'function') return false
    const accepted = send.call(agent, message)
    return accepted?.then ? Promise.resolve(accepted).then(v => v !== false, () => false) : accepted !== false
  } catch {
    return false
  }
}

/**
 * 生成容量回收通知文本。回收是插件主动终止在途派发，和「完成/失败回调」语义不同，
 * 因此使用独立标签 `<supervisor-eviction>`，既让主管有感知，又不冒充完成回调。
 * @param {{childId: string, name?: string, title?: string, task?: string, summary?: string, reason?: string}} input
 * @returns {string}
 */
export function formatEvictionNotice({ childId, name = '', title = '', task = '', summary = '', reason = '容量回收' }) {
  const titleLine = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 200)
  const taskLine = String(task || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  return [
    '<supervisor-eviction>',
    `下属会话：${childId}${name ? `（${name}）` : ''}`,
    `原因：${reason}`,
    titleLine ? `标题：${titleLine}` : '',
    taskLine ? `任务：${taskLine}` : '',
    '',
    '## 说明',
    String(summary || '(无说明)').slice(0, 2000),
    '',
    '该子代理已被插件回收，迟到的汇报与完成回调会被忽略；如需继续请重新派发。',
    '</supervisor-eviction>',
  ]
    .filter((line) => line !== '')
    .join('\n')
}

/**
 * 生成主管侧的派发回调文本。
 * @param {{childId: string, name?: string, title?: string, task?: string, status: string, stopReason?: string, summary?: string}} input
 * @returns {string}
 */
export function formatCallback({ childId, name = '', title = '', task = '', status = 'done', stopReason = '', summary = '', details, scope, acceptance }) {
  const action = ({
    done: '仅核对此项交付与验收证据。全部必要任务通过后再汇总。',
    failed: '保留已验证成果，只补缺口。先改变方法或条件，禁止原样重派。',
    blocked: '确认阻塞条件并协调解除，必要时询问用户。',
    'need-approval': '等待用户明确授权，不要自行扩大权限。',
    stalled: '确认最近进展和阻塞点，必要时调整分工。',
    recovered: '本次派发因插件/宿主重启中断了结算，综合结果无法自动确认；请读取该子代理会话或 supervisor_status 核对结果，必要时重新派发补验。',
  })[status] ?? '仅记录进度，不重复派工或轮询。'
  const titleLine = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 200)
  const taskLine = String(task || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  return [
    '<supervisor-callback>',
    `下属会话：${childId}${name ? `（${name}）` : ''}`,
    `状态：${status}${stopReason ? ` / ${stopReason}` : ''}`,
    titleLine ? `标题：${titleLine}` : '',
    taskLine ? `任务：${taskLine}` : '',
    '',
    `结果摘要：${String(summary || '(无输出)').slice(0, 6000)}`,
    '## details',
    excerpt(details || '(未提供补充细节)', 1200),
    '## 建议动作',
    focusText({ scope, acceptance }),
    action,
    '</supervisor-callback>',
  ]
    .filter((line) => line !== '')
    .join('\n')
}
