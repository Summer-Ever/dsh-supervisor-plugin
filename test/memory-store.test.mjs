// 会话记忆核心模块契约测试（存储 + 渲染）。所有 dataDir 一律用系统临时目录，
// 绝不读写 ~/.dsh/session-memory 的真实记忆，也不打印任何真实记忆内容。
// 覆盖：增删改查、all 顺序（先 global 后 session）、大小写不敏感搜索、id 唯一前缀匹配、
// 会话文件命名与 JSON 文档结构（与源插件 store.js 生成的文档对比）、并发写不丢条目、限额、渲染预算。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  SessionMemoryStore,
  DEFAULT_LIMITS,
  defaultDataDir,
  resolveDataDir,
  listScoped,
} from '../src/memory-store.mjs'
import { renderMemorySection, POLICY_TEXT } from '../src/memory-render.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SOURCE_LIB = path.join(root, '..', 'dsh-session-memory', 'lib')
const SOURCE_STORE = path.join(SOURCE_LIB, 'store.js')
const SOURCE_RENDER = path.join(SOURCE_LIB, 'render.js')

function tempDataDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-memory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeEntry(id, content, createdAt) {
  return { id, content, createdAt, updatedAt: createdAt }
}

function fakeStore(global, session) {
  return { getBoth: () => ({ global, session }) }
}

test('默认限额与 dataDir 解析（不触发任何磁盘读写）', () => {
  assert.deepEqual(DEFAULT_LIMITS, { maxEntriesPerScope: 100, maxCharsPerEntry: 1000 })
  assert.equal(defaultDataDir(), path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'session-memory'))
  assert.equal(resolveDataDir({ dataDir: 'X:\\explicit' }), 'X:\\explicit')
  assert.equal(resolveDataDir({}), defaultDataDir())
})

test('增删改查：add/list/update/remove 与列表按 createdAt 升序', async (t) => {
  const store = new SessionMemoryStore({ dataDir: tempDataDir(t) })
  const sid = 'crud-session'
  const first = await store.add('session', sid, '第一条记忆')
  const second = await store.add('session', sid, '第二条记忆')

  assert.equal(store.list('session', sid).length, 2)
  assert.deepEqual(
    store.list('session', sid).map((entry) => entry.content),
    ['第一条记忆', '第二条记忆'],
  )
  assert.equal(first.id.length, 36)
  assert.equal(typeof first.createdAt, 'number')
  assert.equal(first.createdAt, first.updatedAt)

  const updated = await store.update('session', sid, first.id, '第一条记忆（已改）')
  assert.equal(updated.content, '第一条记忆（已改）')
  assert.equal(updated.id, first.id)
  assert.ok(updated.updatedAt >= first.createdAt)

  const removed = await store.remove('session', sid, second.id)
  assert.equal(removed.id, second.id)
  assert.deepEqual(
    store.list('session', sid).map((entry) => entry.content),
    ['第一条记忆（已改）'],
  )
  assert.equal(store.list('global', sid).length, 0, 'session 写入不应落到 global')
})

test('listScoped：scope=all 时先 global 后 session，每条带自己的 scope', async (t) => {
  const store = new SessionMemoryStore({ dataDir: tempDataDir(t) })
  const sid = 'order-session'
  await store.add('session', sid, '会话记忆')
  await store.add('global', sid, '全局记忆')

  const all = listScoped(store, 'all', sid)
  assert.deepEqual(
    all.map((entry) => [entry.scope, entry.content]),
    [
      ['global', '全局记忆'],
      ['session', '会话记忆'],
    ],
  )
  assert.deepEqual(
    listScoped(store, 'session', sid).map((entry) => entry.scope),
    ['session'],
  )
})

test('search：大小写不敏感子串匹配，空查询返回全部', async (t) => {
  const store = new SessionMemoryStore({ dataDir: tempDataDir(t) })
  const sid = 'search-session'
  await store.add('session', sid, 'Deploy uses PNPM on Windows')
  await store.add('session', sid, '用户偏好中文回复')

  assert.deepEqual(
    store.search('session', sid, 'pnpm').map((entry) => entry.content),
    ['Deploy uses PNPM on Windows'],
  )
  assert.deepEqual(
    store.search('session', sid, 'WINDOWS').map((entry) => entry.content),
    ['Deploy uses PNPM on Windows'],
  )
  assert.equal(store.search('session', sid, '   ').length, 2)
  assert.equal(store.search('session', sid, '不存在的词').length, 0)
})

test('id 匹配：精确、唯一前缀、歧义前缀与无匹配', async (t) => {
  const dir = tempDataDir(t)
  const store = new SessionMemoryStore({ dataDir: dir })
  const sid = 'prefix-session'
  await store.write('session', sid, {
    version: 1,
    scope: 'session',
    sessionId: sid,
    entries: [
      makeEntry('aaaaaaaa-1111-4111-8111-111111111111', '甲', 1),
      makeEntry('aaaaaaaa-2222-4222-8222-222222222222', '乙', 2),
      makeEntry('bbbbbbbb-3333-4333-8333-333333333333', '丙', 3),
    ],
  })

  const exact = await store.update('session', sid, 'bbbbbbbb-3333-4333-8333-333333333333', '丙（精确）')
  assert.equal(exact.content, '丙（精确）')

  const byPrefix = await store.update('session', sid, 'bbbbbbbb', '丙（前缀）')
  assert.equal(byPrefix.content, '丙（前缀）')

  await assert.rejects(
    () => store.update('session', sid, 'aaaaaaaa', '冲突'),
    /is ambiguous; it matches 2 entries/,
  )
  await assert.rejects(() => store.remove('session', sid, 'zzzzzzzz'), /no memory entry matches id "zzzzzzzz"/)
  await assert.rejects(() => store.remove('session', sid, '  '), /memory id must not be empty/)
  assert.equal(store.list('session', sid).length, 3)
})

test('会话文件命名：sessions/<sha256(sessionId).hex 前 40 位>.json，全局为 global.json', async (t) => {
  const dir = tempDataDir(t)
  const store = new SessionMemoryStore({ dataDir: dir })
  const sid = 'naming-session'
  const digest = createHash('sha256').update(sid).digest('hex').slice(0, 40)

  assert.equal(store.sessionFile(sid), path.join(dir, 'sessions', `${digest}.json`))
  assert.equal(store.globalFile(), path.join(dir, 'global.json'))
  await store.add('session', sid, 'x')
  await store.add('global', sid, 'y')
  assert.deepEqual(readdirSync(path.join(dir, 'sessions')), [`${digest}.json`])
  assert.ok(existsSync(path.join(dir, 'global.json')))
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0, '原子写不得残留 tmp')
  assert.throws(() => store.sessionFile(''), /session memory requires a session id/)
  assert.throws(() => store.fileFor('nope', sid), /unknown memory scope "nope"/)
})

test('磁盘文档结构与源插件 store.js 生成的文档一致（文件名、键序、条目字段、缩进 2 + 尾换行）', async (t) => {
  if (!existsSync(SOURCE_STORE)) return t.skip('源插件 lib/store.js 不在本工作区，跳过对比')
  const { SessionMemoryStore: SourceStore } = await import(pathToFileURL(SOURCE_STORE).href)

  const ourDir = tempDataDir(t)
  const srcDir = tempDataDir(t)
  const sid = 'compare-session'
  const ours = new SessionMemoryStore({ dataDir: ourDir })
  const theirs = new SourceStore({ dataDir: srcDir })

  await ours.add('session', sid, 'alpha')
  await ours.add('global', sid, 'beta')
  theirs.add('session', sid, 'alpha')
  theirs.add('global', sid, 'beta')

  // 相对路径（文件名与目录结构）完全一致
  assert.equal(path.relative(ourDir, ours.sessionFile(sid)), path.relative(srcDir, theirs.sessionFile(sid)))
  assert.equal(path.relative(ourDir, ours.globalFile()), path.relative(srcDir, theirs.globalFile()))
  assert.deepEqual(readdirSync(path.join(ourDir, 'sessions')), readdirSync(path.join(srcDir, 'sessions')))

  const ourSession = JSON.parse(readFileSync(ours.sessionFile(sid), 'utf8'))
  const srcSession = JSON.parse(readFileSync(theirs.sessionFile(sid), 'utf8'))
  const ourGlobal = JSON.parse(readFileSync(ours.globalFile(), 'utf8'))
  const srcGlobal = JSON.parse(readFileSync(theirs.globalFile(), 'utf8'))

  assert.deepEqual(Object.keys(ourSession), Object.keys(srcSession))
  assert.deepEqual(Object.keys(ourGlobal), Object.keys(srcGlobal))
  assert.equal(ourSession.version, 1)
  assert.equal(ourSession.scope, 'session')
  assert.equal(ourSession.sessionId, sid)
  assert.equal(ourGlobal.scope, 'global')
  assert.equal('sessionId' in ourGlobal, false)

  assert.deepEqual(Object.keys(ourSession.entries[0]), Object.keys(srcSession.entries[0]))
  assert.deepEqual(Object.keys(ourGlobal.entries[0]), Object.keys(srcGlobal.entries[0]))
  assert.equal(typeof ourSession.entries[0].id, 'string')
  assert.equal(typeof ourSession.entries[0].content, 'string')
  assert.equal(Number.isInteger(ourSession.entries[0].createdAt), true)
  assert.equal(Number.isInteger(ourSession.entries[0].updatedAt), true)

  // 原始字节格式：缩进 2 + 尾换行
  for (const [file, doc] of [
    [ours.sessionFile(sid), ourSession],
    [ours.globalFile(), ourGlobal],
  ]) {
    assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify(doc, null, 2)}\n`)
  }

  // 跨实现可读：源插件的 store 能读我们写的文件，反之亦然
  assert.deepEqual(theirs.list('session', sid).map((entry) => entry.content), ['alpha'])
  assert.deepEqual(ours.list('global', sid).map((entry) => entry.content), ['beta'])
})

test('并发写不丢条目：同一实例并发 20 次 add 后条目数与内容完整', async (t) => {
  const dir = tempDataDir(t)
  const store = new SessionMemoryStore({ dataDir: dir })
  const sid = 'concurrent-session'

  await Promise.all(Array.from({ length: 20 }, (_, index) => store.add('session', sid, `memory-${index}`)))

  const entries = store.list('session', sid)
  assert.equal(entries.length, 20)
  assert.equal(new Set(entries.map((entry) => entry.content)).size, 20)
  const onDisk = JSON.parse(readFileSync(store.sessionFile(sid), 'utf8'))
  assert.equal(onDisk.entries.length, 20, '磁盘文件也必须是 20 条')
})

test('并发写不丢条目：两个 store 实例并发写同一文件（含混合 add/remove）', async (t) => {
  const dir = tempDataDir(t)
  const a = new SessionMemoryStore({ dataDir: dir })
  const b = new SessionMemoryStore({ dataDir: dir })
  const sid = 'concurrent-two-instances'

  await Promise.all([
    ...Array.from({ length: 10 }, (_, index) => a.add('global', sid, `a-${index}`)),
    ...Array.from({ length: 10 }, (_, index) => b.add('global', sid, `b-${index}`)),
  ])
  assert.equal(a.list('global', sid).length, 20)
  assert.equal(b.list('global', sid).length, 20)

  const victim = a.list('global', sid)[0]
  await Promise.all([
    a.remove('global', sid, victim.id),
    ...Array.from({ length: 5 }, (_, index) => b.add('global', sid, `c-${index}`)),
  ])
  const entries = a.list('global', sid)
  assert.equal(entries.length, 24)
  assert.equal(entries.some((entry) => entry.id === victim.id), false)
})

test('限额：每 scope 100 条、单条 1000 字，空内容/非字符串/重复内容被拒', async (t) => {
  const store = new SessionMemoryStore({ dataDir: tempDataDir(t) })
  const sid = 'limits-session'

  for (let index = 0; index < 100; index += 1) {
    await store.add('session', sid, `entry-${index}`)
  }
  assert.equal(store.list('session', sid).length, 100)
  await assert.rejects(() => store.add('session', sid, 'entry-100'), /limit 100/)
  assert.equal(store.list('session', sid).length, 100, '被拒的写入不得落盘')

  await store.add('global', sid, 'x'.repeat(1000))
  await assert.rejects(() => store.add('global', sid, 'y'.repeat(1001)), /the limit is 1000/)
  await assert.rejects(() => store.add('global', sid, '   '), /must not be empty/)
  await assert.rejects(() => store.add('global', sid, 42), /must be a string/)
  await assert.rejects(() => store.add('global', sid, 'x'.repeat(1000)), /already contains that exact content/)
  assert.equal(store.list('global', sid).length, 1)

  // 自定义限额可覆盖默认值
  const small = new SessionMemoryStore({ dataDir: tempDataDir(t), maxEntriesPerScope: 2, maxCharsPerEntry: 5 })
  await small.add('session', sid, 'abcde')
  await small.add('session', sid, 'fghij')
  await assert.rejects(() => small.add('session', sid, 'klmno'), /limit 2/)
  await assert.rejects(() => small.add('session', sid, 'abcdef'), /the limit is 5/)
})

test('渲染：空库只返回策略文案；两个小节标题与条目格式；输出与源插件 render.js 逐字一致', async (t) => {
  if (!existsSync(SOURCE_RENDER)) return t.skip('源插件 lib/render.js 不在本工作区，跳过对比')
  const source = await import(pathToFileURL(SOURCE_RENDER).href)

  assert.equal(POLICY_TEXT, source.POLICY_TEXT)

  const empty = fakeStore([], [])
  assert.equal(renderMemorySection(empty, 'sid'), POLICY_TEXT)
  assert.equal(renderMemorySection(empty, 'sid'), source.renderMemorySection(empty, 'sid'))

  const global = [makeEntry('11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '全局条目', 1)]
  const session = [makeEntry('22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '会话条目', 2)]
  const store = fakeStore(global, session)
  const text = renderMemorySection(store, 'sid')

  assert.equal(text, source.renderMemorySection(store, 'sid'))
  assert.ok(text.startsWith(`${POLICY_TEXT}\n\n`))
  assert.ok(text.includes('### Global memory\n- [11111111] 全局条目'))
  assert.ok(text.includes('### Current session memory\n- [22222222] 会话条目'))
  assert.ok(text.indexOf('### Global memory') < text.indexOf('### Current session memory'))
})

test('渲染预算：超出预算整条丢弃并给出省略提示，最终长度不超过 maxPromptChars', async (t) => {
  const source = existsSync(SOURCE_RENDER) ? await import(pathToFileURL(SOURCE_RENDER).href) : null
  const long = (id) => makeEntry(id, `${id}-${'z'.repeat(4000)}`, 1)
  const global = [long('11111111-1111-4111-8111-111111111111'), long('11111112-1111-4111-8111-111111111112')]
  const session = [long('22222221-2222-4222-8222-222222222221'), long('22222222-2222-4222-8222-222222222222')]
  const store = fakeStore(global, session)

  // 默认 6000 预算：第一条整条保留，其余三条超预算整条丢弃（不截断），末尾给出省略提示
  const text = renderMemorySection(store, 'sid')
  assert.ok(text.length <= 6000)
  assert.match(text, /\(\+3 more memories omitted due to prompt budget\)/)
  assert.ok(text.includes(`### Global memory\n- [${global[0].id.slice(0, 8)}] ${global[0].content}`))
  for (const entry of [global[1], session[0], session[1]]) {
    assert.equal(text.includes(entry.content), false, `超预算条目必须整条丢弃：${entry.id}`)
  }
  assert.equal(text.includes('### Current session memory'), false)
  if (source) assert.equal(text, source.renderMemorySection(store, 'sid'))

  // 极小预算：最终硬 slice 到 maxPromptChars
  const tight = { maxPromptChars: 400 }
  const sliced = renderMemorySection(store, 'sid', tight)
  assert.ok(sliced.length <= tight.maxPromptChars)
  assert.ok(sliced.startsWith(POLICY_TEXT))
  if (source) assert.equal(sliced, source.renderMemorySection(store, 'sid', tight))

  // 预算充足时不丢弃任何条目
  const roomyStore = fakeStore(
    [makeEntry('33333333-3333-4333-8333-333333333333', '全局短条目', 1)],
    [makeEntry('44444444-4444-4444-8444-444444444444', '会话短条目', 2)],
  )
  const roomy = renderMemorySection(roomyStore, 'sid', { maxPromptChars: 6000 })
  assert.equal(roomy.includes('more memories omitted'), false)
  assert.ok(roomy.includes('- [33333333] 全局短条目'))
  assert.ok(roomy.includes('- [44444444] 会话短条目'))
})
