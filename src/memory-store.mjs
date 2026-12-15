// 会话记忆存储层：移植自 dsh-session-memory/lib/store.js，磁盘格式与原实现逐字节一致
// （global.json；sessions/<sha256(sessionId).hex.slice(0,40)>.json；文档 {version,scope,[sessionId],entries}；
//  条目 {id,content,createdAt,updatedAt}；缩进 2 + 尾换行；同目录 tmp + rename 原子替换）。
// 与原实现的唯一差异：写操作按「绝对文件路径」在进程内串行排队（withFileLock），
// 读-改-写整体在队列内完成，因此并发 add/update/remove 不会互相覆盖丢条目；磁盘格式与文件名不变。
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

export const DEFAULT_LIMITS = {
  maxEntriesPerScope: 100,
  maxCharsPerEntry: 1000,
}

// 同一文件的写操作串行执行，不同文件互不阻塞。进程级共享：两个 store 实例指向同一 dataDir 也生效。
const FILE_QUEUES = new Map()

function withFileLock(file, task) {
  const key = path.resolve(file)
  const previous = FILE_QUEUES.get(key) ?? Promise.resolve()
  const result = previous.then(() => task())
  // 队列尾部永远 swallow，某一任务抛错不会卡死后续任务。
  const tail = result.then(
    () => {},
    () => {},
  )
  FILE_QUEUES.set(key, tail)
  tail.then(() => {
    if (FILE_QUEUES.get(key) === tail) FILE_QUEUES.delete(key)
  })
  return result
}

function nowMs() {
  return Date.now()
}

function readJson(file, scope) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw new Error(`session-memory: cannot read ${scope} store at ${file}: ${error?.message ?? String(error)}`)
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      throw new Error('expected an object with an entries array')
    }
    return parsed
  } catch (error) {
    throw new Error(`session-memory: corrupted ${scope} store at ${file}: ${error?.message ?? String(error)}`)
  }
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore cleanup failure */
    }
    throw new Error(`session-memory: cannot write store at ${file}: ${error?.message ?? String(error)}`)
  }
}

function assertContent(content, maxCharsPerEntry) {
  if (typeof content !== 'string') throw new Error('memory content must be a string')
  const text = content.trim()
  if (text.length === 0) throw new Error('memory content must not be empty')
  if (text.length > maxCharsPerEntry) {
    throw new Error(`memory content is ${text.length} characters; the limit is ${maxCharsPerEntry}`)
  }
  return text
}

function matchEntry(entries, idOrPrefix) {
  const needle = String(idOrPrefix ?? '').trim()
  if (needle.length === 0) throw new Error('memory id must not be empty')
  const exact = entries.find((entry) => entry.id === needle)
  if (exact) return exact
  const matches = entries.filter((entry) => entry.id.startsWith(needle))
  if (matches.length === 0) throw new Error(`no memory entry matches id "${needle}"`)
  if (matches.length > 1) {
    throw new Error(
      `id "${needle}" is ambiguous; it matches ${matches.length} entries (${matches.map((entry) => entry.id.slice(0, 8)).join(', ')})`,
    )
  }
  return matches[0]
}

export function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'session-memory')
}

/** 与源插件 index.js 的 dataDir 解析一致：显式 config.dataDir 优先，否则 DSH_HOME/session-memory 或 ~/.dsh/session-memory。 */
export function resolveDataDir(config = {}) {
  return config?.dataDir ?? defaultDataDir()
}

export class SessionMemoryStore {
  constructor(options = {}) {
    const dataDir = options.dataDir ?? defaultDataDir()
    if (typeof dataDir !== 'string' || dataDir.length === 0) throw new Error('SessionMemoryStore requires dataDir')
    this.dataDir = dataDir
    this.maxEntriesPerScope = options.maxEntriesPerScope ?? DEFAULT_LIMITS.maxEntriesPerScope
    this.maxCharsPerEntry = options.maxCharsPerEntry ?? DEFAULT_LIMITS.maxCharsPerEntry
  }

  globalFile() {
    return path.join(this.dataDir, 'global.json')
  }

  sessionFile(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('session memory requires a session id')
    const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 40)
    return path.join(this.dataDir, 'sessions', `${digest}.json`)
  }

  /** scope → 磁盘文件的唯一映射，写操作按它排队。 */
  fileFor(scope, sessionId) {
    if (scope === 'global') return this.globalFile()
    if (scope !== 'session') throw new Error(`unknown memory scope "${scope}"`)
    return this.sessionFile(sessionId)
  }

  read(scope, sessionId) {
    if (scope === 'global') {
      const parsed = readJson(this.globalFile(), 'global')
      return parsed ?? { version: 1, scope: 'global', entries: [] }
    }
    if (scope !== 'session') throw new Error(`unknown memory scope "${scope}"`)
    const parsed = readJson(this.sessionFile(sessionId), 'session')
    return parsed ?? { version: 1, scope: 'session', sessionId, entries: [] }
  }

  /** 整份覆盖写入（排队执行）。调用方若基于旧快照回写，仍可能覆盖别人新加的条目，优先用 add/update/remove。 */
  async write(scope, sessionId, document) {
    const file = this.fileFor(scope, sessionId)
    return withFileLock(file, () => {
      writeJsonAtomic(file, document)
    })
  }

  async add(scope, sessionId, content) {
    const file = this.fileFor(scope, sessionId)
    return withFileLock(file, () => {
      const text = assertContent(content, this.maxCharsPerEntry)
      const document = this.read(scope, sessionId)
      if (document.entries.some((entry) => entry.content === text)) {
        throw new Error(`this ${scope} memory already contains that exact content`)
      }
      if (document.entries.length >= this.maxEntriesPerScope) {
        throw new Error(
          `the ${scope} memory store already holds ${document.entries.length} entries (limit ${this.maxEntriesPerScope}); update or remove an older memory first`,
        )
      }
      const timestamp = nowMs()
      const entry = { id: randomUUID(), content: text, createdAt: timestamp, updatedAt: timestamp }
      document.entries.push(entry)
      writeJsonAtomic(file, document)
      return entry
    })
  }

  list(scope, sessionId) {
    return [...this.read(scope, sessionId).entries].sort((a, b) => a.createdAt - b.createdAt)
  }

  search(scope, sessionId, query) {
    const needle = String(query ?? '').trim().toLowerCase()
    const entries = this.list(scope, sessionId)
    if (needle.length === 0) return entries
    return entries.filter((entry) => entry.content.toLowerCase().includes(needle))
  }

  async update(scope, sessionId, idOrPrefix, content) {
    const file = this.fileFor(scope, sessionId)
    return withFileLock(file, () => {
      const text = assertContent(content, this.maxCharsPerEntry)
      const document = this.read(scope, sessionId)
      const entry = matchEntry(document.entries, idOrPrefix)
      if (document.entries.some((other) => other.id !== entry.id && other.content === text)) {
        throw new Error(`this ${scope} memory already contains that exact content`)
      }
      entry.content = text
      entry.updatedAt = nowMs()
      writeJsonAtomic(file, document)
      return entry
    })
  }

  async remove(scope, sessionId, idOrPrefix) {
    const file = this.fileFor(scope, sessionId)
    return withFileLock(file, () => {
      const document = this.read(scope, sessionId)
      const entry = matchEntry(document.entries, idOrPrefix)
      document.entries = document.entries.filter((candidate) => candidate.id !== entry.id)
      writeJsonAtomic(file, document)
      return entry
    })
  }

  getBoth(sessionId) {
    return {
      global: this.list('global', sessionId),
      session: this.list('session', sessionId),
    }
  }
}

/**
 * 源插件 index.js 的 listAll 语义：scope="all" 时先 global 后 session，每条附带自己的 scope。
 * 供后续工具注册复用，避免在 index.js 里再写一份顺序逻辑。
 */
export function listScoped(store, scope, sessionId) {
  const decorate = (entry, entryScope) => ({ ...entry, scope: entryScope })
  if (scope === 'all') {
    return [
      ...store.list('global', sessionId).map((entry) => decorate(entry, 'global')),
      ...store.list('session', sessionId).map((entry) => decorate(entry, 'session')),
    ]
  }
  return store.list(scope, sessionId).map((entry) => decorate(entry, scope))
}
