// 全局记忆写入策略：移植自 dsh-session-memory/lib/policy.js，语义与正则逐字一致，fail-closed。
// 只有用户在「当前请求」里明确说“记入全局记忆”/“global memory”才允许 scope="global"；
// 事件访问器不可用、读到空文本或读不到用户消息时一律拒绝（fail-closed）。
export const GLOBAL_REQUEST_PATTERN = /(全局记忆|记入全局|写入全局|存到全局|全局长期记忆|global\s+memory|globally)/iu

export const GLOBAL_NEGATION_PATTERN =
  /(不要|别|不用|无需|禁止|不需要|never|don't|do not|not)[^。！？\n]{0,16}(全局记忆|global\s+memory)/iu

export function extractText(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

export function sessionEvents(session) {
  if (!session) return []
  for (const key of ['snapshotEvents', 'ownEvents', 'events']) {
    try {
      const value = session[key]
      if (typeof value === 'function') {
        const result = value.call(session)
        if (Array.isArray(result)) return result
        continue
      }
      if (Array.isArray(value)) return value
    } catch {
      /* try the next accessor */
    }
  }
  return []
}

export function latestUserText(session) {
  const events = sessionEvents(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== 'user/message') continue
    const message = event.data
    if (!message) continue
    const kind = message.source?.kind
    if (kind !== 'user') continue
    const text = extractText(message)
    if (text.length > 0) return text
  }
  return ''
}

export function assertGlobalAllowed(session, config = {}) {
  if (config.globalRequiresExplicitRequest === false) return
  const text = latestUserText(session)
  if (GLOBAL_REQUEST_PATTERN.test(text) && !GLOBAL_NEGATION_PATTERN.test(text)) return
  throw new Error(
    'global memory requires the user to explicitly say "记入全局记忆" or "global memory" in the current request; use scope="session" instead',
  )
}

/**
 * 源插件 index.js checkGlobal 的等价物：scope="global" 必须同时满足
 * ① 调用方显式带 confirm_global=true；② 当前用户请求明确要求写入全局记忆。
 * scope 非 global 时直接放行。任一条件不满足即抛错（fail-closed）。
 */
export function assertGlobalScope(session, params = {}, config = {}) {
  const scope = params?.scope
  if (scope !== 'global') return
  if (params?.confirm_global !== true) throw new Error('writing global memory requires confirm_global=true')
  assertGlobalAllowed(session, config)
}
