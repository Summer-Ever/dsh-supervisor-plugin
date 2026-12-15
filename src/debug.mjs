// Only retain structural data. Never store request payloads, raw errors or absolute paths.
const recent = new Map()
function classify(error, fallback) {
  const native = String(error?.code || '')
  if (/^(?:EACCES|EPERM|ENOENT|ENOSPC|EBUSY|EEXIST|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ESUPERVISORSTALE|busy|busy-agent|mode-disabled|unknown-action|unsupported)$/.test(native)) return native
  const text=String(error?.message || '')
  if (/timeout|超时/i.test(text)) return 'TIMEOUT'
  if (/\b401\b|\b403\b/.test(text)) return 'AUTH_REJECTED'
  if (/\b429\b/.test(text)) return 'RATE_LIMIT'
  if (error instanceof SyntaxError) return 'SYNTAX_ERROR'
  if (error instanceof TypeError) return 'TYPE_ERROR'
  return fallback
}
export function recordIssue(session, stage, error, code = 'INTERNAL') {
  const frames = []
  for (const line of String(error?.stack || new Error().stack).split('\n').slice(1)) {
    const match = line.match(/(?:\/|\\)dsh-supervisor[\\/](index\.js|src[\\/][\w.-]+\.mjs):(\d+):(\d+)\)?$/)
    if (match && !match[1].endsWith('debug.mjs')) frames.push(match[1].replaceAll('\\','/')+':'+match[2]+':'+match[3])
    if (frames.length === 4) break
  }
  if (!frames.length && error) return recordIssue(session,stage,null,classify(error,code))
  const issue = {time:new Date().toISOString(), stage, code:classify(error,code), frames}
  if (session) {
    const rows = recent.get(session) || []
    recent.delete(session)
    recent.set(session,[issue,...rows].slice(0,8))
    if (recent.size > 100) recent.delete(recent.keys().next().value)
  }
  return issue
}
export const recentIssues = session => recent.get(session)?.slice() || []
export const marker = issue => `[SV ${issue.stage} ${issue.code} ${issue.frames.join(' > ')}]`
