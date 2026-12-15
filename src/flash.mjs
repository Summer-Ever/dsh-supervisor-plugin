import path from 'node:path'

// Track calls, not file contents. A different offset still belongs to the same file.
export function observe(b, name, args, cwd, now = Date.now()) {
  const p = b.activity ??= { streak: 0, reads: 0, queries: 0, peak: 0 }
  p.lastTool = name
  p.lastAt = now
  if (name === 'todo_write') return
  if (!['read','grep','glob','web_search','web_fetch','advanced_search'].includes(name)) {
    p.queries = p.streak = 0
    return
  }
  p.queries++
  if (name !== 'read' || typeof args?.file_path !== 'string') { p.streak = 0; return }
  const file = path.resolve(cwd || '.', args.file_path)
  const key = process.platform === 'win32' ? file.toLowerCase() : file
  p.streak = p.file === key ? p.streak + 1 : 1
  p.file = key
  p.reads++
  p.peak = Math.max(p.peak, p.streak)
  if (b.flash && p.streak >= 5 && !p.warnedAt) {
    p.warnedAt = now
    return `连续读取同一文件 ${p.streak} 次，已提醒复核方向。仅为风险信号，勿重复派工。`
  }
}

export function focusHint(b) {
  if (!b?.flash) return ''
  const p = b.activity
  if (p?.streak >= 5) return `暂停顺序翻页（连续 ${p.streak} 次）。先用符号搜索定位，确需通读时先报告调用关系或验收依据。无新证据就报 stalled。`
  if (p?.streak >= 3 || p?.queries >= 6) return '复核原任务，说明新证据与下一项最小检查。不要为了读完文件而翻页。'
  return '先查符号、报错或调用点，默认只读相关的 80–160 行。'
}
