// 回归：并发 setSessionFlags（含首次注册的新会话）不得产生未处理的 ESUPERVISORSTALE。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-registry-race-'))
process.env.SUPERVISOR_HOME = HOME
const db = await import('../src/store.mjs')
test.after?.(() => rmSync(HOME, { recursive: true, force: true }))

test('已存在会话：并发 setSessionFlags 不抛 ESUPERVISORSTALE，最终标记保留', async () => {
  const id = 'race-existing'
  await db.registerSession({ sessionId: id, cwd: '', title: 'race' })
  const rows = await Promise.all(Array.from({ length: 20 }, (_, i) => db.setSessionFlags(id, { supervisor: true, enabled: true, label: `L${i}` })))
  assert.equal(rows.length, 20)
  assert.equal(rows.every(row => row?.supervisor === true && row?.enabled === true), true)
  const reg = db.loadRegistry()
  assert.equal(reg.sessions[id].supervisor, true)
  assert.equal(reg.sessions[id].enabled, true)
  assert.ok(reg.rev >= 21)
})

test('新会话：并发 setSessionFlags 先建行再写标记，不丢标记也不泄漏未处理拒绝', async () => {
  const id = 'race-new'
  const rows = await Promise.all(Array.from({ length: 12 }, (_, i) => db.setSessionFlags(id, { supervisor: true, enabled: true, label: `N${i}` })))
  assert.equal(rows.length, 12)
  assert.equal(rows.every(row => row?.supervisor === true && row?.enabled === true), true)
  const reg = db.loadRegistry()
  assert.equal(reg.sessions[id].supervisor, true)
  assert.equal(reg.sessions[id].enabled, true)
})

test('同一 tick 连续启用/停用：同步返回最新行，最终状态由最后一次写入决定', async () => {
  const id = 'race-toggle'
  await db.registerSession({ sessionId: id, cwd: '', title: 'race' })
  const on = db.setSessionFlags(id, { supervisor: true, enabled: true, label: '主管' })
  const off = db.setSessionFlags(id, { supervisor: true, enabled: false, label: '主管' })
  const [a, b] = await Promise.all([on, off])
  assert.equal(a.label, '主管')
  assert.equal(b.enabled, false)
  const reg = db.loadRegistry()
  assert.equal(reg.sessions[id].supervisor, true)
  assert.equal(reg.sessions[id].enabled, false)
})

test('saveRegistryWith(() => undefined) 是无操作，绝不能清空登记表', async () => {
  const id = 'race-noop'
  await db.registerSession({ sessionId: id, cwd: '', title: 'noop' })
  await db.setSessionFlags(id, { supervisor: true, enabled: true, label: '主管' })
  await db.saveRegistryWith(() => undefined)
  const reg = db.loadRegistry()
  assert.equal(reg.sessions[id]?.supervisor, true)
  assert.equal(reg.sessions[id]?.enabled, true)
})
