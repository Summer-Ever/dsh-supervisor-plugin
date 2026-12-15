// 回归：状态文件「存在但解析失败」必须 fail-closed（抛错、不写默认值），不得当成首次启动整份覆盖。
// 另：BOM（\uFEFF）开头的 settings.json 必须能正常读取。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-corrupt-'))
process.env.SUPERVISOR_HOME = HOME
process.env.SUPERVISOR_DISABLE_LOCK = '1'
const db = await import('../src/store.mjs')

const SETTINGS = path.join(HOME, 'settings.json')
const REGISTRY = path.join(HOME, 'registry.json')
const CORRUPT = '{"globalRules": ["keep-me"], "enabled": tru' // 截断的 JSON

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}
const raw = file => readFileSync(file, 'utf8')

test('带 BOM 的 settings.json 能正常读取（不抛错、不丢规则）', () => {
  write(SETTINGS, `\uFEFF${JSON.stringify({ rev: 1, globalRules: ['r1', 'r2'], enabled: true })}`)
  const s = db.loadSettings()
  assert.deepEqual(s.globalRules, ['r1', 'r2'])
  assert.equal(s.enabled, true)
})

test('settings.json 损坏时 loadSettings 抛错，saveSettings 不写回默认值（磁盘内容未被覆盖）', async () => {
  write(SETTINGS, CORRUPT)
  assert.throws(() => db.loadSettings(), err => {
    assert.equal(err.name, 'StoreCorruptError')
    assert.ok(err.message.includes(SETTINGS), '错误信息必须含文件绝对路径')
    assert.ok(err.message.includes('文件已损坏，请检查或从备份恢复'), '错误信息必须含处理建议')
    return true
  })
  assert.throws(() => db.saveSettings({ enabled: false }), err => err.name === 'StoreCorruptError')
  await assert.rejects(db.updateSettings(cur => ({ ...cur, enabled: false })), err => err.name === 'StoreCorruptError')
  assert.equal(raw(SETTINGS), CORRUPT, '损坏文件内容必须原样保留')
})

test('mutateJson 遇到损坏文件时抛错且不写', async () => {
  const file = path.join(HOME, 'sessions', 'corrupt-session.json')
  write(file, CORRUPT)
  await assert.rejects(
    db.mutateJson(file, cur => ({ ...cur, touched: true }), { fallback: { sessionId: 'corrupt-session' } }),
    err => {
      assert.equal(err.name, 'StoreCorruptError')
      assert.ok(err.message.includes(file))
      assert.ok(err.message.includes('文件已损坏，请检查或从备份恢复'))
      return true
    },
  )
  assert.equal(raw(file), CORRUPT, 'mutateJson 不得写入')

  // 走 mutateJson 的上层入口同样 fail-closed
  write(SETTINGS, CORRUPT)
  await assert.rejects(db.saveGlobalRoutingModes({ economy: { mode: 'economy', routes: [] } }), err => err.name === 'StoreCorruptError')
  assert.equal(raw(SETTINGS), CORRUPT)
})

test('registry.json 损坏时 loadRegistry / saveRegistryWith 抛错且不写回 {sessions:{}}', async () => {
  write(REGISTRY, CORRUPT)
  assert.throws(() => db.loadRegistry(), err => err.name === 'StoreCorruptError')
  await assert.rejects(db.saveRegistryWith(reg => ({ ...reg, sessions: { x: {} } })), err => err.name === 'StoreCorruptError')
  assert.equal(raw(REGISTRY), CORRUPT)
})

test('文件不存在时仍走默认初始化（不得改变现有行为）', async () => {
  rmSync(SETTINGS, { force: true })
  rmSync(REGISTRY, { force: true })
  const s = db.loadSettings()
  assert.deepEqual(s.globalRules, [])
  assert.deepEqual(db.loadRegistry().sessions, {})
  await db.updateSettings(cur => ({ ...cur, enabled: false }))
  await db.saveRegistryWith(reg => ({ ...reg, sessions: { ok: { sessionId: 'ok' } } }))
  assert.equal(db.loadSettings().enabled, false)
  assert.equal(db.loadRegistry().sessions.ok.sessionId, 'ok')
})

test.after?.(() => rmSync(HOME, { recursive: true, force: true }))
