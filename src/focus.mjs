import { focusHint } from './flash.mjs'
// The original assignment stays in the dispatch record. Keep its beginning and end visible.
export function excerpt(value, limit) {
  const text = String(value ?? '').trim()
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.6)
  return text.slice(0, head) + '…[中段省略]…' + text.slice(-(limit - head))
}

// 不设字数上限：只要求是文本且非空（给了就必须有内容）。简短与否由工具说明提示模型自觉。
export function focusFields(args) {
  const fields = {}
  for (const key of ['scope', 'acceptance']) {
    if (args[key] == null) continue
    if (typeof args[key] !== 'string') throw Error(`${key} 须为文本`)
    const text = args[key].trim()
    if (!text) throw Error(`${key} 不能为空：请给出要点，写得简短即可`)
    fields[key] = text
  }
  return fields
}

export function focusText({ scope, acceptance }) {
  return [scope && `工作范围：${scope}`, acceptance && `验收条件：${acceptance}`].filter(Boolean).join('\n')
}

export function checkpoint(entry, budget, now) {
  const lines = [focusText(entry)]
  if (entry.handoff) lines.push(excerpt(entry.handoff, 420))
  lines.push('失败先找反证，证据冲突就换假设。汇报写明证据位置、已排除方向和未测项；修复后按原条件复测。')
  if (entry.resultSummary) lines.push(`上次汇报（仅供参考）：${excerpt(entry.resultSummary, 240)}`)
  if (budget) {
    if (budget.completed - budget.repeatAt <= 2) lines.push('最近 8 次查询中同一请求已出现至少 3 次。复用已有结果，检查是否有新证据，无法推进就报告具体缺口。')
    lines.push(focusHint(budget))
    const ratio = Math.max(budget.completed / (budget.steps ?? Infinity), budget.used / (budget.tokens ?? Infinity), (now - budget.start) / ((budget.minutes ?? Infinity) * 60000))
    lines.push(`已用 ${budget.completed}/${budget.steps ?? '∞'} 步，已记录 ${budget.used}/${budget.tokens ?? '∞'} Token。`)
    if (ratio >= 0.8) lines.push('预算将尽。停止扩大搜索，只做关键验证，立即交回证据和未完成项。')
    else if (ratio >= 0.5 || budget.completed >= 6) lines.push('复核原目标。只做能补齐验收证据的下一步，连续两次无新证据就报 stalled 并结束。')
  }
  lines.push('每次调用工具前确认它能验证哪一项。跳过旁支问题，满足验收条件即报 done 并结束。')
  return lines.filter(Boolean).join('\n')
}
