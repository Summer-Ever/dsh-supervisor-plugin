// Run node scripts/build-client.mjs after changing this template or the parser.
//
// 标题栏“主管”按钮已按用户要求移除：本插件不再向任何 slot 注册入口，
// 也不读取/隐藏其他插件的按钮。回执入口统一由 dsh-supervisor-envelope
// 在 conversation.session.header.utilities 的 order:-10 位置提供。
// lib/supervisor-session.js 仍是回执解析与主管识别启发式的唯一权威来源，
// 继续原样内联在下方标记处，供构建校验与 envelope 侧对照。
window.__ModuleLoader__.load({
  id: 'dsh-supervisor-ui',
  factory(require) {
    /**
 * dsh-supervisor-ui · 回执解析与主管会话识别（唯一来源）。
 *
 * 本文件是纯脚本片段（无 import/export），由 scripts/build-client.mjs 原样内联进
 * lib/client.js 的工厂函数体；scripts/verify-client.mjs 会断言两者逐字一致。
 * 改了这里必须重新运行 `node scripts/build-client.mjs`。
 *
 * 现状（已核验）：主管标记写在宿主文件里 —— dsh-supervisor 把
 * `sessions[sessionId].supervisor === true` 写进 dshHome/supervisor/registry.json
 * （dsh-supervisor/src/store.mjs 的 setSessionFlags、dsh-supervisor/docs/INTEGRATION.md）。
 * 浏览器里的 client 半边没有任何已核验的通道能读到它（SessionSummary / SessionSnapshot
 * 无该字段，ctx.remote 没有 supervisor namespace，$on 白名单里没有 supervisor 事件）。
 *
 * 因此这里只做**纯客户端事件启发式**：扫描本会话已加载的事件窗口，找出 dsh-supervisor
 * 注入的 `<supervisor-callback>` / `<supervisor-eviction>` 回执（notify.mjs 的
 * formatCallback / formatEvictionNotice）。
 *   - 找到 ≥1 条回执 → 启发式判定为主管会话（true）；
 *   - 一条都没有 → **未判定**（null），调用方必须显示「未识别主管会话（退化模式）」。
 * 永远不返回 false：没有回执不等于不是主管会话（可能是还没派发过子代理）。
 *
 * 数据来源只有本会话自己的事件窗口（ctx.sessions.binding(sessionId).eventSource），
 * 不存在跨会话共享的 store。
 */

/** 识别方式与理由；mode 为 'degraded' 时调用方必须显示退化提示。 */
const SUPERVISOR_DETECTION = Object.freeze({
  mode: 'degraded',
  reason: '客户端读不到宿主 supervisor/registry.json；仅按本会话事件里的 <supervisor-callback> / <supervisor-eviction> 回执做启发式识别',
})

/** dsh-supervisor/src/notify.mjs 使用的两种回执标签。 */
const RECEIPT_TAGS = Object.freeze(['supervisor-callback', 'supervisor-eviction'])

/** 读取一行 `标签：值`（notify.mjs 用全角冒号）。 */
function receiptField(body, label) {
  const match = new RegExp('^' + label + '：(.*)$', 'm').exec(body)
  return match === null ? '' : match[1].trim()
}

/** 把一个事件的文本内容拼出来；只认 user/message。 */
function receiptText(event) {
  if (!event || typeof event !== 'object' || event.type !== 'user/message') return ''
  const data = event.data
  if (!data || typeof data !== 'object') return ''
  const content = Array.isArray(data.content)
    ? data.content
    : (data.message && Array.isArray(data.message.content) ? data.message.content : [])
  let text = ''
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text' && block.kind !== 'text') continue
    if (typeof block.text === 'string') text += block.text
  }
  return text
}

/** 本事件是否是一条回执（source.kind 命中，或文本以回执标签开头）。 */
function isReceiptEvent(event) {
  if (!event || typeof event !== 'object' || event.type !== 'user/message') return false
  const data = event.data
  const kind = data && data.source && typeof data.source.kind === 'string' ? data.source.kind : ''
  if (RECEIPT_TAGS.indexOf(kind) >= 0) return true
  const text = receiptText(event).trimStart()
  for (const tag of RECEIPT_TAGS) {
    if (text.indexOf('<' + tag + '>') === 0) return true
  }
  return false
}

/** 解析一段回执文本；没有对应标签时返回 null。 */
function parseReceipt(text, tag) {
  const open = '<' + tag + '>'
  const close = '</' + tag + '>'
  const start = text.indexOf(open)
  if (start < 0) return null
  const end = text.indexOf(close, start + open.length)
  const body = text.slice(start + open.length, end < 0 ? text.length : end)

  const [head, ...sections] = body.split(/^##[ \t]+(结果摘要|说明|details|详情|建议动作)[ \t]*\r?$/im)
  const childLine = receiptField(head, '下属会话')
  const childMatch = /^(\S+?)(?:（(.*)）)?$/.exec(childLine)
  const fields = {}
  for (let i = 0; i < sections.length; i += 2) fields[sections[i].toLowerCase()] = sections[i+1].trim()
  return {
    raw: text,
    details: fields.details || fields['详情'] || '',
    action: fields['建议动作'] || '',
    tag,
    kind: tag === 'supervisor-callback' ? 'callback' : 'eviction',
    childId: childMatch === null ? childLine : childMatch[1],
    name: childMatch === null || childMatch[2] === undefined ? '' : childMatch[2],
    status: receiptField(head, '状态'),
    reason: receiptField(head, '原因'),
    task: receiptField(head, '任务'),
    summary: fields['结果摘要'] || receiptField(head, '结果摘要') || fields['说明'] || '',
  }
}

/**
 * 从本会话的事件窗口里收集回执（按事件顺序）。
 * @param {readonly unknown[] | undefined} entries SessionEventLikeEntry[] 或裸事件数组
 * @returns {{tag: string, kind: string, childId: string, name: string, status: string, reason: string, task: string, summary: string, seq: number, time: number}[]}
 */
function collectReceipts(entries, sessionId) {
  const receipts = []
  if (!Array.isArray(entries)) return receipts
  for (const entry of entries) {
    const event = entry && typeof entry === 'object' && entry.event !== undefined ? entry.event : entry
    if (!isReceiptEvent(event)) continue
    if (sessionId && [entry.sessionId, event.sessionId, event.data?.sessionId].some(id => id != null && id !== sessionId)) continue
    const text = receiptText(event)
    const seq = typeof event.seq === 'number' ? event.seq : receipts.length
    const time = typeof event.time === 'number' ? event.time : 0
    let matched = false
    for (const tag of RECEIPT_TAGS) {
      const receipt = parseReceipt(text, tag)
      if (receipt === null) continue
      matched = true
      receipt.seq = seq
      receipt.time = time
      receipts.push(receipt)
    }
    if (!matched) {
      // source.kind 命中但文本里没有标签：仍然记一条，保留原文，不丢信号。
      const kind = event.data && event.data.source && typeof event.data.source.kind === 'string'
        ? event.data.source.kind
        : 'supervisor-callback'
      receipts.push({
        raw: text, details: '', action: '',
        tag: kind,
        kind: kind === 'supervisor-eviction' ? 'eviction' : 'callback',
        childId: '',
        name: '',
        status: '',
        reason: '',
        task: '',
        summary: text.trim().slice(0, 200),
        seq,
        time,
      })
    }
  }
  return receipts
}

/**
 * 启发式判定：只有本会话出现过回执才敢说是主管会话。
 * @param {readonly unknown[]} receipts collectReceipts 的结果
 * @returns {true|null} true=识别为主管会话；null=未判定（退化模式）
 */
function detectSupervisorSession(receipts) {
  return Array.isArray(receipts) && receipts.length > 0 ? true : null
}

/** 一条回执在面板里的多行文本。 */
function formatReceipt(receipt) {
  const head = receipt.kind === 'callback'
    ? '回执 · ' + (receipt.status || '未知状态')
    : '回收 · ' + (receipt.reason || '未知原因')
  const who = receipt.childId + (receipt.name ? '（' + receipt.name + '）' : '')
  const first = [head, who, receipt.task].filter(Boolean).join(' · ')
  const second = receipt.summary.replace(/\s+/g, ' ').slice(0, 200)
  return first + '\n' + second
}

/** 面板最多列出的回执条数（最新的在最后）。 */
const RECEIPT_LIMIT = 20

/**
 * 面板内容模型：纯数据，React 渲染与断言共用。
 * @param {string} sessionId 当前会话 id
 * @param {readonly unknown[]} receipts 本会话识别到的回执
 * @param {string} note 事件源不可用等补充说明
 * @returns {{detection: true|null, lines: {className: string, text: string}[]}}
 */
function panelModel(sessionId, receipts, note) {
  const list = Array.isArray(receipts) ? receipts : []
  const detection = detectSupervisorSession(list)
  const lines = [
    { className: 'title', text: '主管模式' },
    {
      className: 'badge',
      text: detection === true
        ? '已识别为主管会话（事件启发式）'
        : '未识别主管会话（退化模式）',
    },
    { className: 'row', text: '当前 sessionId：' + (sessionId || '（未取得 sessionId）') },
    { className: 'note', text: SUPERVISOR_DETECTION.reason },
  ]
  if (note) lines.push({ className: 'degraded', text: note })
  if (list.length === 0) {
    lines.push({ className: 'note', text: '本会话未识别到回执（空态）' })
    return { detection, lines }
  }
  lines.push({ className: 'note', text: '本会话识别到 ' + list.length + ' 条回执：' })
  for (const receipt of list.slice(-RECEIPT_LIMIT)) {
    lines.push({ className: 'receipt', text: formatReceipt(receipt), receipt })
  }
  return { detection, lines }
}

    return {
      name: 'dsh-supervisor-ui',
      // 不再注入 slots/sessions：没有入口就没有订阅，也就没有需要清理的资源。
      apply() {},
    }
  },
})