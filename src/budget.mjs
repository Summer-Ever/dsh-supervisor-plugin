// Limits apply to a single supervisor activation. Count cached input once as part of inputTokens.
export const FLASH_MODEL = /(?:deepseek|ds).*?(?:flash|4[.-]?1f)/i
export function isFlashModel(model) {
  return FLASH_MODEL.test(String(model ?? ''))
}

export function limitsFor(args) {
  const limits = {}
  for (const key of ['tokens','steps','minutes']) {
    const value = args['max_'+key]
    if (value == null) continue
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
  if (b.tokens && b.used >= b.tokens) return 'tokens'
  if (b.steps && b.completed >= b.steps) return 'steps'
  if (b.minutes && now - b.start >= b.minutes * 60000) return 'time'
}
