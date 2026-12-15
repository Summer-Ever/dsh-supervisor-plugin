import { deliverToAgent, formatCallback } from './notify.mjs'

export function inbox(ctx, wait = 1500) {
  const queues = new Map()
  function flush(supervisor) {
    const q = queues.get(supervisor)
    if (!q) return
    queues.delete(supervisor)
    clearTimeout(q.timer)
    const rows = [...q.items.values()]
    const text = rows.length === 1 ? rows[0].text : rows.map(r => r.short).join('\n')
    Promise.resolve(deliverToAgent(ctx, supervisor, text, true)).then(ok => {
      for (const r of rows) for (const resolve of r.listeners) resolve(ok)
    })
  }
  ctx.effect?.(() => () => { for (const supervisor of queues.keys()) flush(supervisor) })
  return (supervisor, id, status, text, row) => {
    if (!['done','failed','running','resumed'].includes(status)) {
      const q = queues.get(supervisor)
      const stale = q?.items.get(id)
      if (stale) {
        q.items.delete(id)
        if (!q.items.size) { clearTimeout(q.timer); queues.delete(supervisor) }
        for (const resolve of stale.listeners) resolve(false)
      }
      return deliverToAgent(ctx, supervisor, text)
    }
    const found = ctx.agents?.get?.(supervisor)
    if (!wait || (!queues.has(supervisor) && (found?.agent ?? found)?.status !== 'running')) return deliverToAgent(ctx, supervisor, text, true)
    return new Promise(resolve => {
      let q = queues.get(supervisor)
      if (!q) {
        q = { items: new Map(), timer: setTimeout(() => flush(supervisor), wait) }
        queues.set(supervisor, q)
      }
      const listeners = q.items.get(id)?.listeners ?? []
      listeners.push(resolve)
      const short = formatCallback({ childId: id, status, title: row?.title, summary: String(row?.resultSummary || text).slice(0,240), details: '验收前用 supervisor_status(child_id) 查看完整证据。' })
      q.items.set(id, { listeners, short, text })
      if (q.items.size >= 6) flush(supervisor)
    })
  }
}
