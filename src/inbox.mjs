// 回调合并收件箱：同一主管在窗口内堆积的多条回执合并成一次投递，避免一条回执触发主管一轮。
import { deliverToAgent, formatCallback } from './notify.mjs'

// 需要主管立刻处理的紧急态：不参与合并，立即直投（走 steer/followup 非 quiet 路径）。
const BATCHABLE = ['done', 'failed', 'running', 'resumed']

/**
 * @param {any} ctx
 * @param {number} [wait] 合并窗口毫秒；0/未启用时直通，不排队。
 * @param {{deliverToAgent?: Function, setTimeout?: Function, clearTimeout?: Function, setInterval?: Function, clearInterval?: Function}} [deps] 仅测试注入用。
 */
export function inbox(ctx, wait = 1500, deps = {}) {
  const deliver = deps.deliverToAgent ?? deliverToAgent
  const schedule = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const cancel = deps.clearTimeout ?? ((t) => clearTimeout(t))
  const poll = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms))
  const unpoll = deps.clearInterval ?? ((t) => clearInterval(t))
  const queues = new Map()

  function settle(rows, ok) {
    for (const r of rows) for (const resolve of r.listeners) resolve(ok)
  }

  function agentOf(supervisor) {
    try {
      const found = ctx?.agents?.get?.(String(supervisor))
      return found?.agent ?? found ?? null
    } catch {
      return null
    }
  }

  // 只有明确 running 才算忙；agent 不存在/取不到一律视为空闲（直投）。
  function isBusy(supervisor) {
    const agent = agentOf(supervisor)
    return !!agent && agent.status === 'running'
  }

  // 清掉该队列的全部唤醒源（窗口兜底定时器、轮询、事件退订）。
  function release(q) {
    cancel(q.timer)
    if (q.poll) { try { unpoll(q.poll) } catch { /* ignore */ } q.poll = null }
    for (const off of q.offs) { try { off() } catch { /* 退订失败不影响投递 */ } }
    q.offs.length = 0
  }

  // 单一 flush 守卫：先从 queues 删除并清掉所有唤醒源，后续任何路径再进来都拿不到 q。
  function flush(supervisor) {
    const q = queues.get(supervisor)
    if (!q) return
    queues.delete(supervisor)
    release(q)
    const rows = [...q.items.values()]
    const text = rows.length === 1 ? rows[0].text : rows.map(r => r.short).join('\n')
    // 任何失败都必须让每一条回执拿到明确出口（resolve(false)），交给 index.js deliver() 的重试，
    // 绝不能既不 resolve 也不 reject 导致回执静默丢失。
    let pending
    try {
      pending = Promise.resolve(deliver(ctx, supervisor, text, true))
    } catch {
      settle(rows, false)
      return
    }
    pending.then(ok => settle(rows, ok), () => settle(rows, false))
  }

  // 挂起期间的「一变空闲就合并投递」唤醒源，逐级降级，任何一级不可用都不抛错：
  // a) agent.whenIdle()；b) ctx.on('agent/status'|'session/event')；c) 50ms 短轮询；d) 只剩窗口兜底。
  function armWatch(supervisor, q) {
    const onIdle = () => { if (!isBusy(supervisor)) flush(supervisor) }
    let armed = false
    try {
      const p = agentOf(supervisor)?.whenIdle?.()
      if (p && typeof p.then === 'function') { p.then(onIdle, () => {}); armed = true }
    } catch { /* 降级到下一级 */ }
    if (!armed) {
      for (const event of ['agent/status', 'session/event']) {
        try {
          if (typeof ctx?.on !== 'function') break
          const handler = () => onIdle()
          ctx.on(event, handler)
          const off = () => { if (typeof ctx.off === 'function') ctx.off(event, handler) }
          q.offs.push(off)
          armed = true
          break
        } catch { /* 降级到下一级 */ }
      }
    }
    if (!armed) {
      try { q.poll = poll(onIdle, 50) } catch { /* 只剩窗口兜底 */ }
    }
  }

  ctx.effect?.(() => () => { for (const supervisor of [...queues.keys()]) flush(supervisor) })

  return (supervisor, id, status, text, row) => {
    if (!BATCHABLE.includes(status)) {
      const q = queues.get(supervisor)
      const stale = q?.items.get(id)
      if (stale) {
        q.items.delete(id)
        if (!q.items.size) { release(q); queues.delete(supervisor) }
        for (const resolve of stale.listeners) resolve(false)
      }
      return deliver(ctx, supervisor, text)
    }
    // wait 未启用时保持直通。
    if (!wait) return deliver(ctx, supervisor, text, true)
    // 主管空闲（agent 不存在或 status !== 'running'）且没有待投递队列：立即直投，不等合并窗口。
    if (!queues.has(supervisor) && !isBusy(supervisor)) {
      try {
        return Promise.resolve(deliver(ctx, supervisor, text, true)).then(ok => ok, () => false)
      } catch {
        return Promise.resolve(false)
      }
    }
    return new Promise(resolve => {
      let q = queues.get(supervisor)
      if (!q) {
        q = { items: new Map(), timer: schedule(() => flush(supervisor), wait), poll: null, offs: [] }
        queues.set(supervisor, q)
        armWatch(supervisor, q)
      }
      const listeners = q.items.get(id)?.listeners ?? []
      listeners.push(resolve)
      const short = formatCallback({ childId: id, status, title: row?.title, summary: String(row?.resultSummary || text).slice(0, 240), details: '验收前用 supervisor_status(child_id) 查看完整证据。' })
      // Map.set 保留首次插入序；同 childId 只覆盖文本/listeners，位置不变。
      q.items.set(id, { listeners, short, text })
      if (q.items.size >= 6) flush(supervisor)
    })
  }
}
