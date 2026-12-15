// 命令回执解包（Node 侧唯一实现）。
// 回执形态：{ kind:'success', text:<摘要或 JSON>, data:<完整 state>, format:'summary'|'json' }。
// 规则：1) 结构化 data 优先；2) 仅当 text 确为 JSON 时才解析；3) 摘要/纯文本一律回退为文本态，绝不抛异常。
export function unwrapCommandReply(result) {
  if (result && typeof result === 'object' && result.data !== undefined && result.data !== null) return result.data
  const text = typeof result?.text === 'string' ? result.text.trim() : ''
  if (text) {
    const head = text[0]
    if (head === '{' || head === '[' || head === '"') {
      try { return JSON.parse(text) } catch { /* 不是合法 JSON：按摘要回退 */ }
    }
  }
  // 无 data 且 text 非 JSON：回退为最小 state（models 必须是数组，UI 会直接 .filter）。
  return { hint: '', summary: text, models: [], config: null, enabled: false }
}
