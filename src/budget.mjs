// Limits apply to a single supervisor activation. Count cached input once as part of inputTokens.
export const FLASH_MODEL = /(?:deepseek|ds).*?(?:flash|4[.-]?1f)/i
export function isFlashModel(model) {
  return FLASH_MODEL.test(String(model ?? ''))
}

// 缺省上限：调用方省略 max_* 时也必须有界，取插件现有保守默认（与 schema 描述一致）。
export const DEFAULT_LIMITS = Object.freeze({ tokens: 400000, steps: 24, minutes: 20 })

export function limitsFor(args) {
  const limits = {}
  for (const key of ['tokens','steps','minutes']) {
    const value = args['max_'+key]
    if (value == null) { limits[key] = DEFAULT_LIMITS[key]; continue }
    if (!Number.isSafeInteger(value) || value < 1) throw Error(`预算 ${key} 必须是正整数`)
    limits[key] = value
  }
  return limits
}

export function budgetPrompt({ tokens, steps, minutes }) {
  const parts = [tokens && `${tokens} 个累计输入输出 Token`, steps && `${steps} 步`, minutes && `${minutes} 分钟`].filter(Boolean)
  return parts.length ? `本次最多 ${parts.join('、')}。` : ''
}

export function account(b, event, now) {
  if (event?.type === 'assistant/message' || event?.type === 'step/end') {
    const { turn, step, usage } = event.data || {}
    const key = `${turn}/${step}`
    const message = event.type === 'assistant/message'
    const slot = message ? 'lastMessage' : 'lastStep'
    if (step == null || b[slot] !== key) {
      b[slot] = key
      if (message) {
        const valid = n => Number.isSafeInteger(n) && n >= 0
        if (valid(usage?.inputTokens) && valid(usage?.outputTokens)) b.used += usage.inputTokens + usage.outputTokens
        else {
          b.incomplete++
          for (const n of [usage?.inputTokens, usage?.outputTokens]) if (valid(n)) b.used += n
        }
      } else b.completed++
    }
  }
  // meter 任何情况下都必须能判定超限：预算对象缺项时回落到保守默认，绝不允许“无上限”。
  const tokens = Number.isSafeInteger(b.tokens) && b.tokens > 0 ? b.tokens : DEFAULT_LIMITS.tokens
  const steps = Number.isSafeInteger(b.steps) && b.steps > 0 ? b.steps : DEFAULT_LIMITS.steps
  const minutes = Number.isSafeInteger(b.minutes) && b.minutes > 0 ? b.minutes : DEFAULT_LIMITS.minutes
  if (b.used >= tokens) return 'tokens'
  if (b.completed >= steps) return 'steps'
  if (now - b.start >= minutes * 60000) return 'time'
}
