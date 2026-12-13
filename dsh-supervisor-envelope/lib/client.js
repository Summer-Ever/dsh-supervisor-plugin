/**
 * dsh-supervisor-envelope · Client half.
 *
 * 把主管子代理回执从 Web 聊天流里摘掉，入口置于会话标题栏按钮左侧（order:-10，
 * 本插件唯一的入口；dsh-supervisor-ui 的“主管”按钮已移除）。
 *
 * 已核验的宿主契约（照做，不自行发挥）：
 *   1. 注册一个 exclusive 的 `target: 'chat'` 定义：claim 生效后同 target 的其它
 *      定义（ui-chat 的 `input-message`）不再收到该事件，原始回调文本被隐藏；
 *      `buildViewNode` 产出一条自定义 kind（supervisor-receipt-divider）的 visible
 *      chat 节点，由本插件注册到 keyed 槽 `conversation.chat.node`（ChatNodeSeat
 *      按 node.kind 分发，见 dsh-client-ui-chat chat/ChatNodeSeat.tsx:167）的
 *      ReceiptDivider 渲染成「细分割线 + 中间“回执”」。running 也出分割线，
 *      但只有终态才弹通知（见 trackReceipts 的 TERMINAL 过滤）。
 *   2. 判定条件（任一命中）：`source.kind === 'supervisor-callback'`、文本以
 *      `<supervisor-callback>` 开头，或已登记主管会话里的宿主原生子代理通知
 *      （source.kind 为 agent-message / subagent-settled，首帧即 claim，不闪现原始卡片）。
 *   3. 回执入口挂在 session 级 list 槽 `conversation.session.header.utilities`；
 *      提示与回执面板用 `position: fixed` + `createPortal(..., document.body)` 渲染
 *      （titleCluster 是 `overflow: clip` + mask fade，浮层挂在槽内会被裁掉）；
 *      容器 `pointer-events: none`，浮层自身 `pointer-events: auto`。
 *
 * 主管识别与数据通道（沿用 dsh-supervisor-ui supervisor-panel 的做法）：
 *   - 纯客户端事件启发式：扫描 `sessions.binding(sessionId).eventSource` 的本会话
 *     事件窗口，`collectReceipts` + `detectSupervisorSession`（≥1 条回执 → 主管会话）。
 *     普通会话（0 条回执）不渲染任何入口。下方“回执解析与识别”段与
 *     dsh-supervisor-ui/lib/supervisor-session.js 保持同源（逐函数拷贝）。
 *   - 按 sessionId 隔离：binding.sessionId 与 props 不一致时拒收；组件 key=sessionId，
 *     切换会话即卸载旧订阅。不使用模块级共享 store。
 *
 * 面板：来源（下属会话）分组卡片；每条回执默认收拢为小信封 + 状态徽章 + 时间 +
 * 4 行摘要（-webkit-line-clamp: 4，摘要截断上限 200 字符不变）；点击单条展开完整
 * details / 建议动作（无分段时回退原文），再次点击收起，各条独立。
 *
 * 时序：单条 180ms 入场 / 4000ms 停留 / 240ms 淡出。
 * 状态：只有终态（done / failed / blocked / need-approval / aborted）弹信封；
 *       其余静默登记为已见，不弹也不显示未读数（徽标固定为「✉ 回执」）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-supervisor-envelope',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const PLUGIN_ID = 'dsh-supervisor-envelope'
    const STYLE_KEY = PLUGIN_ID + '/envelope.css'
    /** session 级 list 槽（list / session）。 */
    const SLOT_KEY = 'conversation.session.header.utilities'
    const ENTRY_ID = 'supervisor-envelope'
    const CHAT_KIND = 'supervisor-callback-hidden'
    /** 对话流分割线节点的自定义 kind（keyed 槽 conversation.chat.node 的注册键）。 */
    const DIVIDER_KIND = 'supervisor-receipt-divider'
    const CHAT_NODE_SLOT = 'conversation.chat.node'
    const CALLBACK_TAG = '<supervisor-callback>'
    const ENTER_MS = 180
    const HOLD_MS = 4000
    const EXIT_MS = 240
    const MAX_VISIBLE = 3
    const TERMINAL_STATUSES = ['done', 'failed', 'blocked', 'need-approval', 'aborted']
    const TERMINAL = new Set(TERMINAL_STATUSES)
    const STATUS_LABELS = {
      done: '完成',
      failed: '失败',
      blocked: '受阻',
      'need-approval': '待批准',
      aborted: '已中止',
      // watchdog 检查单不是子代理终态：用「待回报 / 超时提醒」两个独立标签，
      // 避免被读成「完成回执」。
      check: '待回报',
      reminder: '超时提醒',
    }
    /**
     * 宿主原生子代理通知的 source.kind（全部来自子代理的汇报/通知）：
     *   - agent-message / subagent-settled：dsh-subagent/src/continuation-messages.ts:15,30
     *   - team-message：dsh-agent-team/src/types.ts:121-127（历史 Team 信箱投递，
     *     发送方字段是 senderId 而非 senderSessionId）。
     * 其余宿主 MessageSourceMap kind（goal/agent-instructions/compact-checkpoint/
     * session-reference/skill-invocation/skill-catalog/model/tool/system-prompt）是系统注入，不是子代理汇报，不纳入。
     */
    const HOST_NOTICE_KINDS = new Set(['agent-message', 'subagent-settled', 'team-message'])
    /** subagent-settled 的 stopReason → 回执状态；未知原因保持非终态（不弹、只分割线）。 */
    const STOP_STATUS = { completed: 'done', aborted: 'aborted', error: 'failed', 'max-tokens': 'failed', refusal: 'failed' }
    /**
     * 主管会话集合：组件渲染/面板扫描登记（notify.mjs 只向主管会话投递回执）。
     * 仅用于面板 collectHostNotices 的会话过滤；chat claim 的归属判据见 senderIsSubagent
     * （真实宿主事件无 sessionId，不能靠本集合 gate match）。
     */
    const supervisorSessions = new Set()
    function markSupervisor(sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') supervisorSessions.add(sessionId)
    }
    /** 每个会话组默认列出的回执条数；更早的回执只报数量，不打破新→旧顺序。 */
    const GROUP_VISIBLE = 3
    /** 收拢态摘要截断上限（与 supervisor-panel formatReceipt 相同，不得提高）。 */
    const SUMMARY_LIMIT = 200

    /* ---------------------------------------------------------------- *
     * 回执解析与主管识别 —— 与 dsh-supervisor-ui/lib/supervisor-session.js
     * 同源拷贝（该文件是权威来源；改那边须同步这里）。
     * ---------------------------------------------------------------- */

    /**
     * 回执标签：
     *   - supervisor-callback / supervisor-eviction：dsh-supervisor/src/notify.mjs 投递，
     *     文本自带标签，source.kind 固定为 'supervisor-callback'。
     *   - supervisor-check / supervisor-reminder：watchdog 的检查单/再提醒
     *     （dsh-supervisor/src/watchdog.mjs:149 renderCheckRequest、:170 renderReminder）。
     *     它们同样经 deliverToAgent 以 user 消息投递（source.kind 也是
     *     'supervisor-callback'），因此必须按正文首标签识别，不能只看 source.kind。
     */
    const RECEIPT_TAGS = Object.freeze(['supervisor-callback', 'supervisor-eviction', 'supervisor-check', 'supervisor-reminder'])
    const CHECK_TAG = 'supervisor-check'
    const REMINDER_TAG = 'supervisor-reminder'
    /** 检查单/再提醒在面板里的独立状态键（不是子代理终态）。 */
    const CHECK_STATUS = 'check'
    const REMINDER_STATUS = 'reminder'

    /** 读取一行 `标签：值`（notify.mjs 用全角冒号）。 */
    function receiptField(body, label) {
      const match = new RegExp('^' + label + '：(.*)$', 'm').exec(body)
      return match === null ? '' : match[1].trim()
    }

    /** 标签 → 回执 kind；callback / eviction 之外的 watchdog 文本用独立 kind。 */
    function receiptKindFromTag(tag) {
      if (tag === 'supervisor-eviction') return 'eviction'
      if (tag === CHECK_TAG) return 'check'
      if (tag === REMINDER_TAG) return 'reminder'
      return 'callback'
    }

    /** 正文首标签是 watchdog 检查单/提醒时返回独立状态键，否则 ''。 */
    function watchdogStatus(text) {
      const head = String(text || '').trimStart()
      if (head.indexOf('<' + CHECK_TAG + '>') === 0) return CHECK_STATUS
      if (head.indexOf('<' + REMINDER_TAG + '>') === 0) return REMINDER_STATUS
      return ''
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
        kind: receiptKindFromTag(tag),
        childId: childMatch === null ? childLine : childMatch[1],
        name: childMatch === null || childMatch[2] === undefined ? '' : childMatch[2],
        status: receiptField(head, '状态'),
        reason: receiptField(head, '原因'),
        title: receiptField(head, '标题'),
        task: receiptField(head, '任务'),
        summary: fields['结果摘要'] || receiptField(head, '结果摘要') || fields['说明'] || '',
      }
    }

    /** 读取 watchdog 检查单块里的一行 `- 标签：值`（全角/半角冒号都认）。 */
    function bulletField(block, label) {
      const match = new RegExp('^[ \\t]*[-*][ \\t]*' + label + '[：:](.*)$', 'm').exec(block)
      return match === null ? '' : match[1].trim()
    }

    /**
     * 解析 `<supervisor-check>`：一条消息最多含 3 张检查单（renderCheckRequest），
     * 每张各自成一条回执（同一 seq 用 instance 区分稳定键），随后按 childId 归组。
     */
    function parseCheckReceipts(text, tag) {
      const open = '<' + tag + '>'
      const close = '</' + tag + '>'
      const start = text.indexOf(open)
      if (start < 0) return []
      const end = text.indexOf(close, start + open.length)
      const body = text.slice(start + open.length, end < 0 ? text.length : end)
      const blocks = body.split(/^###[ \t]+检查单[ \t]+\d+[ \t]*\/[ \t]*\d+[ \t]*\r?$/m)
      const sections = blocks.length > 1 ? blocks.slice(1) : [body]
      const receipts = []
      for (const block of sections) {
        const childLine = bulletField(block, '下属会话')
        const childMatch = /^(\S+?)(?:（(.*)）)?$/.exec(childLine)
        const rawTitle = bulletField(block, '标题')
        // watchdog 对无标题写 '(未命名)'；统一成空串，交给面板回落「未命名任务」。
        const title = rawTitle === '(未命名)' || rawTitle === '（未命名）' ? '' : rawTitle
        const wait = bulletField(block, '已等待')
        const attemptMatch = /^[ \t]*[-*][ \t]*第[ \t]*(\d+)[ \t]*次提醒/m.exec(block)
        const attempt = attemptMatch === null ? '' : attemptMatch[1]
        const parts = []
        if (wait) parts.push('已等待 ' + wait)
        if (attempt) parts.push('第 ' + attempt + ' 次提醒')
        receipts.push({
          raw: text,
          details: '',
          action: '',
          tag,
          kind: receiptKindFromTag(tag),
          status: CHECK_STATUS,
          checkId: bulletField(block, '检查单 ID'),
          childId: childMatch === null ? childLine : childMatch[1],
          name: childMatch === null || childMatch[2] === undefined ? '' : childMatch[2],
          title,
          reason: '',
          task: '',
          summary: parts.join(' · '),
          instance: receipts.length,
        })
      }
      return receipts
    }

    /**
     * 解析 `<supervisor-reminder>`：每行 `- <检查单 ID> · 下属 <会话> · 已等待 N 分钟 · 第 N 次提醒`
     * 拆成一条回执；解析不到任何行时保留整段为单条，避免丢信号。
     */
    function parseReminderReceipts(text, tag) {
      const open = '<' + tag + '>'
      const close = '</' + tag + '>'
      const start = text.indexOf(open)
      if (start < 0) return []
      const end = text.indexOf(close, start + open.length)
      const body = text.slice(start + open.length, end < 0 ? text.length : end)
      const receipts = []
      for (const line of body.split(/\r?\n/)) {
        const match = /^[ \t]*[-*][ \t]*(\S+)[ \t]*·[ \t]*下属[ \t]+(\S+?)[ \t]*·[ \t]*已等待[ \t]+(\d+)[ \t]*分钟[ \t]*·[ \t]*第[ \t]+(\d+)[ \t]*次提醒/.exec(line)
        if (match === null) continue
        receipts.push({
          raw: text,
          details: '',
          action: '',
          tag,
          kind: receiptKindFromTag(tag),
          status: REMINDER_STATUS,
          checkId: match[1],
          childId: match[2],
          name: '',
          title: '',
          reason: '',
          task: '',
          summary: '已等待 ' + match[3] + ' 分钟 · 第 ' + match[4] + ' 次提醒',
          instance: receipts.length,
        })
      }
      if (receipts.length === 0) {
        receipts.push({
          raw: text, details: '', action: '',
          tag,
          kind: receiptKindFromTag(tag),
          status: REMINDER_STATUS,
          checkId: '', childId: '', name: '', title: '', reason: '', task: '',
          summary: body.trim().replace(/\s+/g, ' ').slice(0, SUMMARY_LIMIT),
          instance: 0,
        })
      }
      return receipts
    }

    /** 按标签解析全部回执；watchdog 检查单/提醒可能一消息多条。 */
    function parseReceipts(text, tag) {
      if (tag === CHECK_TAG) return parseCheckReceipts(text, tag)
      if (tag === REMINDER_TAG) return parseReminderReceipts(text, tag)
      const receipt = parseReceipt(text, tag)
      return receipt === null ? [] : [receipt]
    }

    /** 从本会话的事件窗口里收集回执（按事件顺序，拒收错标 sessionId 的事件）。 */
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
          const parsed = parseReceipts(text, tag)
          if (parsed.length === 0) continue
          matched = true
          for (const receipt of parsed) {
            receipt.seq = seq
            receipt.time = time
            receipts.push(receipt)
          }
        }
        if (!matched) {
          // source.kind 命中但文本里没有标签：仍然记一条，保留原文，不丢信号。
          const kind = event.data && event.data.source && typeof event.data.source.kind === 'string'
            ? event.data.source.kind
            : 'supervisor-callback'
          receipts.push({
            raw: text, details: '', action: '',
            tag: kind,
            kind: receiptKindFromTag(kind),
            childId: '',
            name: '',
            status: '',
            reason: '',
            title: '',
            task: '',
            summary: text.trim().slice(0, 200),
            seq,
            time,
          })
        }
      }
      return receipts
    }

    /** 启发式判定：只有本会话出现过回执才敢说是主管会话（true / null，永不 false）。 */
    function detectSupervisorSession(receipts) {
      return Array.isArray(receipts) && receipts.length > 0 ? true : null
    }

    /* ---------------------------------------------------------------- *
     * 样式
     * ---------------------------------------------------------------- */

    const LAYER_CSS = [
      '[data-supervisor-envelope-layer] {',
      '  position: fixed;',
      '  top: 64px;',
      '  left: 16px;',
      '  max-width: calc(100vw - 32px);',
      '  z-index: 2147483000;',
      '  display: flex;',
      '  flex-direction: column;',
      '  align-items: flex-start;',
      '  gap: 8px;',
      '  pointer-events: none;',
      '}',
      '@keyframes ' + PLUGIN_ID + '-in {',
      '  from { opacity: 0; transform: translateY(-6px); }',
      '  to { opacity: 1; transform: translateY(0); }',
      '}',
      '[data-supervisor-envelope-toast] {',
      '  box-sizing: border-box;',
      '  width: 320px;',
      '  max-width: calc(100vw - 32px);',
      '  padding: 8px 12px;',
      '  border: 1px solid rgba(28, 35, 48, 0.24);',
      '  border-radius: 10px;',
      '  background: Canvas;',
      '  color: CanvasText;',
      '  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '  pointer-events: auto; cursor: pointer; text-align: left;',
      '  animation: ' + PLUGIN_ID + '-in ' + ENTER_MS + 'ms ease-out, ' + PLUGIN_ID + '-out ' + EXIT_MS + 'ms ease-in ' + (ENTER_MS + HOLD_MS) + 'ms forwards;',
      '  animation-play-state: running;',
      '}',
      '@keyframes ' + PLUGIN_ID + '-out { from { opacity: 1 } to { opacity: 0 } }',
      '[data-supervisor-envelope-toast]:hover, [data-supervisor-envelope-toast]:focus-visible { animation-play-state: paused; }',
      '[data-supervisor-envelope-toast] .title { font-weight: 600; }',
      '[data-supervisor-envelope-toast] .body { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; white-space: pre-line; }',
      '[data-supervisor-envelope-badge] {',
      '  pointer-events: auto;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  margin: 0;',
      '  padding: 3px 8px;',
      '  border: 0;',
      '  border-radius: var(--dsw-radius-md, 6px);',
      '  background: transparent;',
      '  color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, currentColor 68%, transparent)));',
      '  font: inherit;',
      '  font-size: 12px;',
      '  line-height: 1.4;',
      '  cursor: pointer;',
      '  box-shadow: none;',
      '  -webkit-tap-highlight-color: transparent;',
      '  transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;',
      '}',
      '[data-supervisor-envelope-badge] .badge-icon { display: inline-flex; align-items: center; font-size: 13px; line-height: 1; }',
      '[data-supervisor-envelope-badge] .badge-label { letter-spacing: 0.01em; }',
      '[data-supervisor-envelope-badge]:hover {',
      '  background: var(--dsw-alias-interactive-bg-hover, var(--accent, color-mix(in srgb, currentColor 12%, transparent)));',
      '  color: var(--dsw-alias-label-primary, var(--accent-foreground, CanvasText));',
      '}',
      '[data-supervisor-envelope-badge]:active {',
      '  background: var(--dsw-alias-interactive-bg-active, var(--accent, color-mix(in srgb, currentColor 18%, transparent)));',
      '}',
      '[data-supervisor-envelope-badge]:focus-visible {',
      '  outline: none;',
      '  box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary, var(--ring, color-mix(in srgb, currentColor 55%, transparent)));',
      '}',
      '[data-supervisor-envelope-panel] {',
      '  pointer-events: auto;',
      '  box-sizing: border-box;',
      '  width: 380px;',
      '  max-width: calc(100vw - 32px);',
      '  max-height: min(60vh, 520px);',
      '  overflow: auto;',
      '  padding: 12px 14px;',
      '  border: 1px solid var(--dsw-alias-border-l2, var(--border, color-mix(in srgb, CanvasText 18%, transparent)));',
      '  border-radius: var(--dsw-radius-lg, 12px);',
      '  background: var(--dsw-alias-bg-overlay, var(--popover, var(--card, Canvas)));',
      '  color: var(--dsw-alias-label-primary, var(--card-foreground, CanvasText));',
      '  box-shadow: 0 16px 40px -12px color-mix(in srgb, CanvasText 28%, transparent), 0 2px 8px -2px color-mix(in srgb, CanvasText 12%, transparent);',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '}',
      '[data-supervisor-envelope-panel] pre {',
      '  margin: 6px 0 0;',
      '  white-space: pre-wrap;',
      '  word-break: break-word;',
      '  font: inherit;',
      '  font-size: 11px;',
      '  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);',
      '}',
      '[data-supervisor-envelope-panel] .panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding-bottom: 8px; margin-bottom: 2px; border-bottom: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, CanvasText 10%, transparent)); }',
      '[data-supervisor-envelope-panel] .panel-title { font-size: 13px; font-weight: 600; letter-spacing: 0.01em; }',
      '[data-supervisor-envelope-panel] .panel-sub { color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); font-size: 11px; overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .sid { padding: 1px 4px; border-radius: 4px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, CanvasText 6%, transparent)); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 10.5px; }',
      '[data-supervisor-envelope-panel] .panel-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 20px 8px 16px; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); }',
      '[data-supervisor-envelope-panel] .empty-icon { font-size: 18px; opacity: 0.55; }',
      '[data-supervisor-envelope-panel] .group { border: 1px solid var(--dsw-alias-border-l1, var(--border, color-mix(in srgb, CanvasText 12%, transparent))); border-radius: var(--dsw-radius-md, 8px); padding: 8px; margin-top: 10px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, CanvasText 4%, transparent)); }',
      '[data-supervisor-envelope-panel] .group-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; font-weight: 600; margin-bottom: 4px; overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .group-identity { min-width: 0; }',
      '[data-supervisor-envelope-panel] .group-title { display: block; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .group-icon { margin-right: 4px; opacity: 0.72; }',
      '[data-supervisor-envelope-panel] .group-name { margin-top: 1px; font-weight: 400; font-size: 11px; line-height: 1.35; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .group-count { font-weight: 400; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); white-space: nowrap; }',
      '[data-supervisor-envelope-panel] .group-more { margin-top: 4px; padding: 4px 6px 0; border-top: 1px dashed var(--dsw-alias-border-l1, color-mix(in srgb, CanvasText 14%, transparent)); font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); }',
      '[data-supervisor-envelope-panel] .receipt { display: block; width: 100%; box-sizing: border-box; text-align: left; font: inherit; color: inherit; background: transparent; border: 0; border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, CanvasText 10%, transparent)); border-radius: 6px; padding: 6px; cursor: pointer; transition: background-color 120ms ease; }',
      '[data-supervisor-envelope-panel] .receipt:first-of-type { border-top: 0; }',
      '[data-supervisor-envelope-panel] .receipt:hover { background: var(--dsw-alias-interactive-bg-hover, var(--accent, color-mix(in srgb, currentColor 8%, transparent))); }',
      '[data-supervisor-envelope-panel] .receipt:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary, var(--ring, color-mix(in srgb, currentColor 45%, transparent))); }',
      '[data-supervisor-envelope-panel] .row-head { display: flex; align-items: center; gap: 6px; margin-bottom: 2px; }',
      '[data-supervisor-envelope-panel] .status { padding: 0 6px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 30%, transparent); background: color-mix(in srgb, currentColor 8%, transparent); font-size: 11px; font-weight: 500; line-height: 1.6; white-space: nowrap; }',
      '[data-supervisor-envelope-panel] .status[data-status="done"] { color: var(--dsw-alias-state-success-primary, #1a7f37); }',
      '[data-supervisor-envelope-panel] .status[data-status="failed"] { color: var(--dsw-alias-state-error-primary, #cf222e); }',
      '[data-supervisor-envelope-panel] .status[data-status="blocked"], [data-supervisor-envelope-panel] .status[data-status="need-approval"] { color: var(--dsw-alias-state-warn-primary, #9a6700); }',
      '[data-supervisor-envelope-panel] .status[data-status="eviction"] { color: var(--dsw-alias-label-secondary, #57606a); }',
      // 检查单提醒 ≠ 完成回执：实底浮层 + 主题 brand/warn 前景 + 左侧色条，
      // 保证 11px 徽章在浅色会话组背景上也达到 ≥4.5:1。
      '[data-supervisor-envelope-panel] .status[data-status="check"], [data-supervisor-envelope-panel] .status[data-status="reminder"] { background: var(--dsw-alias-bg-overlay, #fff); }',
      // 60% 品牌色 + 40% label-primary：浅色下约 7.6:1（纯品牌色对白底仅 4.50），
      // 深色约 8.1:1；品牌感保留，同时给 11px 徽章留足对比度余量。
      '[data-supervisor-envelope-panel] .status[data-status="check"] { color: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6cf6) 60%, var(--dsw-alias-label-primary, CanvasText)); border-style: dashed; }',
      '[data-supervisor-envelope-panel] .status[data-status="reminder"] { color: var(--dsw-alias-state-warn-primary, #9a6700); }',
      '[data-supervisor-envelope-panel] .receipt[data-kind="check"] { box-shadow: inset 3px 0 0 var(--dsw-alias-brand-primary, #3b6cf6); padding-left: 9px; }',
      '[data-supervisor-envelope-panel] .receipt[data-kind="reminder"] { box-shadow: inset 3px 0 0 var(--dsw-alias-state-warn-primary, #9a6700); padding-left: 9px; }',
      '[data-supervisor-envelope-panel] .time { margin-left: auto; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 55%, transparent))); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '[data-supervisor-envelope-panel] .clamp4 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden; overflow-wrap: anywhere; white-space: pre-line; }',
      '[data-supervisor-envelope-divider] { display: flex; align-items: center; gap: 8px; margin: 2px 0; font-size: 11px; line-height: 1.4; color: CanvasText; opacity: 0.72; user-select: none; }',
      '[data-supervisor-envelope-divider] .line { flex: 1 1 auto; height: 1px; background: currentColor; opacity: 0.4; }',
      '[data-supervisor-envelope-divider] .label { flex: 0 0 auto; white-space: nowrap; }',
      '[data-supervisor-envelope-divider][data-status="check"], [data-supervisor-envelope-divider][data-status="reminder"] { opacity: 1; }',
      '[data-supervisor-envelope-divider][data-status="check"] .label { color: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6cf6) 60%, var(--dsw-alias-label-primary, CanvasText)); font-weight: 600; }',
      '[data-supervisor-envelope-divider][data-status="reminder"] .label { color: var(--dsw-alias-state-warn-primary, #9a6700); font-weight: 600; }',
    ].join('\n')

    function styleSelector() {
      return 'style[data-plugin-css="' + STYLE_KEY + '"]'
    }

    function mountStyle() {
      if (typeof document === 'undefined') return function noop() {}
      if (document.querySelector(styleSelector()) !== null) return function noop() {}
      const tag = document.createElement('style')
      tag.dataset.plugin = PLUGIN_ID
      tag.dataset.pluginCss = STYLE_KEY
      tag.textContent = LAYER_CSS
      document.head.appendChild(tag)
      return function unmountStyle() {
        tag.remove()
      }
    }

    /* ---------------------------------------------------------------- *
     * 聊天流摘除（exclusive chat 定义）
     * ---------------------------------------------------------------- */

    /** content 可能是字符串或分片数组；统一取纯文本。 */
    function extractText(content) {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      let out = ''
      for (const part of content) {
        if (typeof part === 'string') out += part
        else if (part && typeof part.text === 'string') out += part.text
      }
      return out
    }

    /** `状态：done / stopReason` → `done`。取不到返回 ''（非终态，只计数）。 */
    function readStatus(text) {
      const matched = /^[ \t]*状态[:：][ \t]*([^\s/]+)/m.exec(String(text || ''))
      return matched === null ? '' : String(matched[1]).toLowerCase()
    }

    /** 双重判据：source.kind === 'supervisor-callback' 或文本以标签开头。 */
    function readReceipt(event) {
      try {
        if (!event || event.type !== 'user/message') return null
        const data = event.data || {}
        const message = data.message && typeof data.message === 'object' ? data.message : {}
        const source = data.source || message.source || {}
        // 与 receiptText 同规：兼容 data.content 与 data.message.content 两种历史形状。
        let text = extractText(data.content)
        if (text === '') text = extractText(message.content)
        // watchdog 检查单/提醒也经 deliverToAgent 投递（source.kind 仍是
        // supervisor-callback），所以 claim 判据必须包含正文首标签。
        const watchdog = watchdogStatus(text)
        const kindHit = source.kind === 'supervisor-callback'
        const tagHit = text.trimStart().startsWith(CALLBACK_TAG) || watchdog !== ''
        if (!kindHit && !tagHit) return null
        const rawId = data.id !== undefined && data.id !== null ? data.id
          : (message.id !== undefined && message.id !== null ? message.id : event.seq)
        return {
          id: String(rawId),
          seq: Number(event.seq) || 0,
          status: watchdog || readStatus(text),
          kind: watchdog || 'callback',
          text,
          at: Date.now(),
        }
      } catch {
        return null
      }
    }

    /**
     * 宿主原生子代理通知（首帧即 claim，杜绝原始卡片闪现）：
     *   - agent-message：createAgentMessage 在正文前加 "Agent X sent a message: " 前缀
     *     （continuation-messages.ts:71），标签判据必然落空，只能按 source.kind + 发送方归属 claim。
     *   - subagent-settled：createSettlementMessage 的完成通知（continuation-messages.ts:168-174），
     *     runtime 子代理终结通知只投递给该子代理的主管 → 形状判据无条件 claim，零异步依赖。
     *   - team-message：Team 信箱投递（dsh-agent-team/src/types.ts:121-127），发送方可能是
     *     根会话（团队成员），只按正证据 claim，不做缺席推断。
     * 归属判据（真实宿主 SessionEvent 无 sessionId 字段，dsh-session/src/types.ts:506-529；
     * match 也只收 event，event-registry.ts:79）：
     *   ① sessions.list.byId[sender].origin==='subagent'（service.ts:36）；
     *   ② sessions.subagentAddress(sender) 已知子代理地址（service.ts:356-358，同步、无需 open）；
     *   ③ 仅 agent-message：list.phase==='ready' 且 sender 不在 byId ⇒ 非根会话即子代理。
     *      闪现根因：切换到主管会话首帧，子代理行可能尚未进 byId（projectList 依赖父会话
     *      projection/catalog 异步补齐，service.ts:638-711），①②落空；ready 列表含全部根会话，
     *      缺席者必为子代理，兜底保证首帧 claim。已知非 subagent 发送方（lead，在 byId）→ 不 claim，
     *      子代理会话收 lead 消息保留原始卡。phase==='pending'（首载列表未到）不做缺席推断。
     */
    function noticeSender(source) {
      const sender = source.senderSessionId !== undefined && source.senderSessionId !== null
        ? source.senderSessionId : source.senderId
      return typeof sender === 'string' ? sender : ''
    }
    /**
     * 宿主英文通知正文里的 agent 名：
     * "Background subagent <name> finished/was stopped/ran out... "（continuation-messages.ts）。
     * 该通知没有「标题：」行，名字只能在正文首行解析。
     */
    function hostNoticeAgentName(text) {
      const match = /^Background subagent\s+(\S+?)\s+(?:finished|was stopped|ran out|declined|failed|ended)\b/.exec(String(text || '').trim())
      return match === null ? '' : match[1]
    }
    /**
     * 派发元数据：父会话投影 subagentCatalog 的 label/name 最权威（持久化、重启后仍在），
     * 其次子会话自身 subagent 投影的 label。取不到时返回空串，由 UI 回落「未命名任务」。
     */
    function subagentMeta(sessions, parentSessionId, childId) {
      const meta = { title: '', name: '' }
      if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== 'function') return meta
      if (typeof childId !== 'string' || childId === '') return meta
      try {
        const snapshot = sessions.list.getSnapshot()
        const projection = snapshot && snapshot.projectionsBySession
          ? snapshot.projectionsBySession[parentSessionId] : undefined
        const catalog = projection && projection.values ? projection.values.subagentCatalog : undefined
        if (Array.isArray(catalog)) {
          const entry = catalog.find(item => item && item.id === childId)
          if (entry) {
            return {
              title: typeof entry.label === 'string' ? entry.label : '',
              name: typeof entry.name === 'string' ? entry.name : '',
            }
          }
        }
        const row = snapshot && snapshot.byId ? snapshot.byId[childId] : undefined
        const identity = row && row.projectionValues ? row.projectionValues.subagent : null
        if (identity && typeof identity.label === 'string') meta.title = identity.label
      } catch { /* 投影未就绪：不阻塞渲染，标题回落到「未命名任务」 */ }
      return meta
    }
    function senderIsSubagent(senderSessionId, sessions) {
      try {
        if (typeof senderSessionId !== 'string' || senderSessionId === '') return false
        if (!sessions) return false
        if (typeof sessions.subagentAddress === 'function' && sessions.subagentAddress(senderSessionId)) return true
        if (!sessions.list || typeof sessions.list.getSnapshot !== 'function') return false
        const byId = sessions.list.getSnapshot().byId
        const summary = byId ? byId[senderSessionId] : undefined
        return !!summary && summary.origin === 'subagent'
      } catch {
        return false
      }
    }
    /** chat claim 与面板归组共用的归属判定，保证两处口径一致。 */
    function hostNoticeClaimed(source, sessions) {
      if (source.kind === 'subagent-settled') return true
      const sender = noticeSender(source)
      if (senderIsSubagent(sender, sessions)) return true
      if (source.kind === 'agent-message') {
        try {
          if (sessions && sessions.list && typeof sessions.list.getSnapshot === 'function') {
            const snap = sessions.list.getSnapshot()
            if (snap.phase === 'ready' && sender !== '' && snap.byId && !snap.byId[sender]) return true
          }
        } catch { /* 保守：不 claim */ }
      }
      return false
    }
    function readHostNotice(event, sessions = sessionsRef) {
      try {
        if (!event || event.type !== 'user/message') return null
        const data = event.data || {}
        const source = data.source || {}
        if (!HOST_NOTICE_KINDS.has(source.kind)) return null
        if (!hostNoticeClaimed(source, sessions)) return null
        const text = extractText(data.content)
        const rawId = data.id !== undefined && data.id !== null ? data.id : event.seq
        const status = source.kind === 'subagent-settled'
          ? (STOP_STATUS[source.stopReason] || '')
          : readStatus(text)
        return {
          id: String(rawId),
          seq: Number(event.seq) || 0,
          status,
          text,
          senderSessionId: noticeSender(source),
        }
      } catch {
        return null
      }
    }

    /** 主管会话面板补充：宿主原生通知按 senderSessionId 归组，与回执同列（不弹通知）。 */
    function collectHostNotices(entries, sessionId) {
      const notices = []
      if (!Array.isArray(entries) || !supervisorSessions.has(sessionId)) return notices
      for (const entry of entries) {
        const event = entry && typeof entry === 'object' && entry.event !== undefined ? entry.event : entry
        if (!event || event.type !== 'user/message') continue
        const data = event.data || {}
        const source = data.source || {}
        if (!HOST_NOTICE_KINDS.has(source.kind)) continue
        // 面板与 chat 同口径；sessions 不可用时（未 install）退化为形状判据——
        // 面板本就仅主管会话渲染（supervisorSessions gate），主管会话里的宿主通知必来自子代理。
        if (sessionsRef !== null && !hostNoticeClaimed(source, sessionsRef)) continue
        if (sessionId && [entry.sessionId, event.sessionId, data.sessionId].some(id => id != null && id !== sessionId)) continue
        const text = extractText(data.content)
        const childId = noticeSender(source)
        const meta = subagentMeta(sessionsRef, sessionId, childId)
        const status = source.kind === 'subagent-settled' ? (STOP_STATUS[source.stopReason] || '') : readStatus(text)
        notices.push({
          raw: text, details: '', action: '',
          tag: 'host-notice', kind: 'callback',
          childId,
          name: meta.name || hostNoticeAgentName(source.summary || text),
          title: meta.title,
          status, reason: '', task: '',
          summary: text.trim().slice(0, SUMMARY_LIMIT),
          seq: typeof event.seq === 'number' ? event.seq : notices.length,
          time: typeof event.time === 'number' ? event.time : 0,
        })
      }
      return notices
    }

    /* ---------------------------------------------------------------- *
     * 提示队列 / 摘要 / 分组
     * ---------------------------------------------------------------- */

    function resolveSessionId(props) {
      const source = props && typeof props === 'object' ? props : {}
      if (typeof source.sessionId === 'string' && source.sessionId !== '') return source.sessionId
      if (typeof source.envelopeSessionId === 'string' && source.envelopeSessionId !== '') {
        return source.envelopeSessionId
      }
      return ''
    }

    function statusLabel(status) {
      return STATUS_LABELS[status] || status || '回执'
    }

    /** `done / stopReason` → `done`；空值返回 ''。 */
    function normStatus(status) {
      return String(status || '').split(/[\s/]/)[0].toLowerCase()
    }

    /** 一条回执的稳定键（同一事件可含多种标签/多张检查单，故带 tag 与 instance）。 */
    function receiptKey(receipt) {
      const instance = typeof receipt.instance === 'number' ? '#' + receipt.instance : ''
      return receipt.seq + ':' + receipt.tag + instance
    }

    /** 浮层对齐会话标题栏徽章；左右各留 16px，窄屏不越出视口。 */
    function computeLayerPosition(rect, viewportWidth, viewportHeight) {
      const panelWidth = Math.min(380, Math.max(0, viewportWidth - 32))
      const maxLeft = Math.max(16, viewportWidth - panelWidth - 16)
      return {
        top: Math.max(16, Math.min(rect.bottom + 8, viewportHeight - 80)),
        left: Math.max(16, Math.min(rect.left, maxLeft)),
      }
    }

    // 原文不变；新格式优先展示任务与结果，旧格式保留两行回退。
    function summarize(text) {
      const lines = text.replace(/<\/?supervisor-callback>/g, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
      const task = lines.find(x => /^任务[:：]/.test(x)) || lines.find(x => /^下属会话[:：]/.test(x))
      const result = lines.find(x => /^结果摘要[:：]/.test(x))
      const head = (result ? [task, result].filter(Boolean) : lines.slice(0, 2)).join('\n')
      return head.length > 160 ? head.slice(0, 160) + '…' : head
    }

    /** 收拢态摘要：截断上限 200 字符（与 supervisor-panel 一致，不得提高）。 */
    function panelSummary(receipt) {
      return String(receipt.summary || receipt.raw || '').replace(/\s+/g, ' ').slice(0, SUMMARY_LIMIT)
    }

    // 最多六个槽位（含正在显示的三个）；溢出移除最早项，历史仍可查看。
    function enqueue(previous, arrivals, now) {
      const queue = previous.slice()
      for (const receipt of arrivals) {
        if (!TERMINAL.has(receipt.status)) continue
        queue.push({ id: receipt.id, at: now, receipts: [receipt] })
        const first = queue.findIndex(x => now - x.at <= 1500)
        const recent = queue.slice(first)
        if (recent.length >= 5 || recent.some(x => x.receipts.length >= 5)) {
          queue.splice(first, recent.length, {
            id: receipt.id, at: now, receipts: recent.flatMap(x => x.receipts),
          })
        }
        if (queue.length > 6) queue.shift()
      }
      return queue
    }

    /** 回执时间序：事件 seq 优先（单调递增），缺失时退回事件时间；两者都缺失按 0。 */
    function receiptOrder(receipt) {
      const seq = Number(receipt && receipt.seq)
      if (Number.isFinite(seq)) return seq
      const time = Number(receipt && receipt.time)
      return Number.isFinite(time) ? time : 0
    }

    /**
     * 按来源（下属会话 childId）分组，未知来源单独成组：
     *   - 组内按时间从新到旧，仅保留最近 GROUP_VISIBLE 条（total 记原始条数）；
     *   - 组间按「该组最新一条」从新到旧，有新回执的会话自然置顶；
     *   - 标题/名字取组内最新一条非空值，避免旧条目的空值覆盖新条目。
     */
    function groupReceipts(receipts) {
      const list = Array.isArray(receipts) ? receipts : []
      const bySource = new Map()
      for (const receipt of list) {
        if (!receipt || typeof receipt !== 'object') continue
        const source = receipt.childId || '（未知来源）'
        let group = bySource.get(source)
        if (!group) {
          group = { source, name: '', title: '', items: [] }
          bySource.set(source, group)
        }
        group.items.push(receipt)
      }
      const groups = Array.from(bySource.values())
      for (const group of groups) {
        group.items.sort((a, b) => receiptOrder(b) - receiptOrder(a))
        group.total = group.items.length
        const named = group.items.find(item => item.name)
        const titled = group.items.find(item => item.title)
        group.name = named ? named.name : ''
        group.title = titled ? titled.title : ''
        group.latest = receiptOrder(group.items[0])
        group.items = group.items.slice(0, GROUP_VISIBLE)
      }
      groups.sort((a, b) => b.latest - a.latest)
      return groups
    }

    /** 会话标题回落顺序：任务标题 →「未命名任务」；UUID 短码不得当主标题。 */
    function groupHeading(group) {
      return group.title || '未命名任务'
    }

    /** 事件时间（ms）→ 本地 hh:mm:ss；0/缺失返回 ''。 */
    function formatTime(time) {
      if (!time) return ''
      const date = new Date(time)
      const pad = value => String(value).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    }

    /** 同一时刻的完整本地化文案（悬停 title），供跨天回执辨别日期。 */
    function timeTitle(time) {
      if (!time) return ''
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
    }

    function timeIso(time) {
      if (!time) return undefined
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
    }

    /* ---------------------------------------------------------------- *
     * 组件
     * ---------------------------------------------------------------- */

    /**
     * 对话流分割线：两侧细线 + 中间“回执”。替代被 exclusive claim 隐藏的原始回调文本。
     * 由 keyed 槽 conversation.chat.node 按 DIVIDER_KIND 分发（props.node 为 chat 节点）。
     */
    function ReceiptDivider(props) {
      const node = props && props.node
      const status = node && node.data && typeof node.data.status === 'string' ? node.data.status : ''
      // 检查单/提醒不是普通完成回执：分割线上直接写明来源。
      const label = status === CHECK_STATUS ? '检查单' : status === REMINDER_STATUS ? '超时提醒' : '回执'
      return h('div', {
        'data-supervisor-envelope-divider': '',
        'data-status': status || 'unknown',
        role: 'separator',
        'aria-label': label,
      },
        h('span', { className: 'line', 'aria-hidden': 'true' }),
        h('span', { className: 'label' }, label),
        h('span', { className: 'line', 'aria-hidden': 'true' }))
    }

    function EnvelopeToast({ item, onDone, onOpen }) {
      const count = item.receipts.length
      const receipt = item.receipts[count - 1]
      return h('button', {
        type: 'button',
        'data-supervisor-envelope-toast': '',
        'data-status': count > 1 ? 'group' : receipt.status,
        onClick: () => onOpen(),
        onAnimationEnd(event) {
          if (event.target === event.currentTarget && event.animationName === PLUGIN_ID + '-out') onDone(item.id)
        },
      },
        h('span', { className: 'title' }, count > 1 ? `✉ ${count} 条回执` : statusLabel(receipt.status)),
        h('span', { className: 'body' }, summarize(receipt.text)))
    }

    /** 单条回执：收拢 = 小图标 + 状态徽章 + 时间 + clamp4 摘要；点击展开/收起。 */
    function ReceiptRow({ receipt, open, onToggle }) {
      const key = receiptKey(receipt)
      // 检查单/提醒用独立 kind 与状态键，不和 done/failed 等终态混用。
      const watchdog = receipt.kind === 'check' ? CHECK_STATUS : receipt.kind === 'reminder' ? REMINDER_STATUS : ''
      const status = receipt.kind === 'eviction'
        ? 'eviction'
        : (watchdog || normStatus(receipt.status) || 'unknown')
      const label = receipt.kind === 'eviction'
        ? '回收' + (receipt.reason ? ' · ' + receipt.reason : '')
        : watchdog ? STATUS_LABELS[watchdog] : statusLabel(normStatus(receipt.status))
      const icon = receipt.kind === 'check' ? '⏱' : receipt.kind === 'reminder' ? '⏰' : '✉'
      const children = [
        h('span', { key: 'head', className: 'row-head' },
          h('span', { className: 'row-env', 'aria-hidden': 'true' }, icon),
          h('span', { className: 'status', 'data-status': status }, label),
          receipt.time ? h('time', {
            key: 'time',
            className: 'time',
            dateTime: timeIso(receipt.time),
            title: timeTitle(receipt.time),
          }, formatTime(receipt.time)) : null),
      ]
      if (open) {
        children.push(h('pre', { key: 'summary', className: 'full' }, receipt.summary || receipt.raw))
        if (receipt.details) children.push(h('pre', { key: 'details', className: 'details' }, 'details\n' + receipt.details))
        if (receipt.action) children.push(h('pre', { key: 'action', className: 'action' }, '建议动作\n' + receipt.action))
        if (!receipt.details && !receipt.action) children.push(h('pre', { key: 'raw', className: 'raw' }, receipt.raw))
      } else {
        children.push(h('span', { key: 'summary', className: 'clamp4' }, panelSummary(receipt)))
      }
      return h('button', {
        type: 'button',
        className: 'receipt',
        'data-supervisor-envelope-receipt': key,
        'data-kind': receipt.kind || 'callback',
        'data-open': open ? 'true' : 'false',
        title: receipt.checkId ? '检查单 ' + receipt.checkId : undefined,
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => onToggle(key),
      }, children)
    }

    /** 回执面板：来源分组卡片，组间/条间均有边框分隔；ref 供外点关闭判定。 */
    function ReceiptPanel({ sessionId, receipts, openIds, onToggle, panelRef }) {
      const groups = groupReceipts(receipts)
      return h('div', {
        ref: panelRef,
        className: PLUGIN_ID + '-panel',
        'data-supervisor-envelope-panel': '',
        'data-session': sessionId,
        role: 'dialog',
        'aria-label': '主管回执',
      },
        h('div', { className: 'panel-head' },
          h('strong', { className: 'panel-title' }, '回执'),
          h('span', { className: 'panel-sub' },
            '会话 ',
            h('code', { className: 'sid' }, sessionId),
            ' · ' + receipts.length + ' 条')),
        groups.length === 0
          ? h('div', { className: 'panel-empty' },
            h('span', { className: 'empty-icon', 'aria-hidden': 'true' }, '✉'),
            h('span', null, '暂无回执'))
          : groups.map(group => {
            const heading = groupHeading(group)
            const hover = group.name ? group.name + '\n' + group.source : group.source
            return h('div', {
              key: 'g:' + group.source,
              className: 'group',
              'data-supervisor-envelope-group': group.source,
            },
              h('div', { className: 'group-head', title: hover },
                h('div', { className: 'group-identity' },
                  h('div', { className: 'group-title' },
                    h('span', { className: 'group-icon', 'aria-hidden': 'true' }, '✉'),
                    h('span', { className: 'group-title-text' }, heading)),
                  group.name && group.name !== heading
                    ? h('div', { className: 'group-name' }, group.name)
                    : null),
                h('span', { className: 'group-count' }, group.total + ' 条')),
              group.items.map(receipt => h(ReceiptRow, {
                key: receiptKey(receipt), receipt, open: !!openIds[receiptKey(receipt)], onToggle,
              })),
              group.total > group.items.length
                ? h('div', { className: 'group-more' },
                  '还有 ' + (group.total - group.items.length) + ' 条更早回执')
                : null)
          }))
    }

    /**
     * 跨挂载持久化的「已见回执」集合，按 sessionId 隔离。
     * 组件因会话切换/刷新而 remount 时，已弹出/已过期/已合并/已关闭的通知
     * 不得重新入队：历史回执在挂载时即登记为已见，绝不补弹。
     */
    const notifiedBySession = new Map()
    function seenSetFor(sessionId) {
      let seen = notifiedBySession.get(sessionId)
      if (!seen) {
        seen = new Set()
        notifiedBySession.set(sessionId, seen)
        // 轻量上限：只保留最近 64 个会话，避免长生命周期内存累积。
        if (notifiedBySession.size > 64) {
          const oldest = notifiedBySession.keys().next().value
          notifiedBySession.delete(oldest)
        }
      }
      return seen
    }

    function EnvelopeHost(props) {
      const sessionId = resolveSessionId(props)
      return sessionId ? h(SessionEnvelope, { key: sessionId, sessionId }) : null
    }

    function SessionEnvelope({ sessionId }) {
      const [, bump] = React.useReducer(n => n + 1, 0)
      const [toasts, setToasts] = React.useState(function initial() { return [] })
      const [expanded, setExpanded] = React.useState(false)
      const [openIds, setOpenIds] = React.useState(function initial() { return {} })
      const anchorRef = React.useRef(null)
      const layerRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const sessionRef = React.useRef(null)
      const [layerStyle, setLayerStyle] = React.useState({ top: 64, left: 16 })

      const feed = React.useMemo(function bindFeed() {
        try {
          const binding = getSessions().binding(sessionId)
          if (!binding || (binding.sessionId != null && binding.sessionId !== sessionId) || !binding.eventSource) return null
          return binding.eventSource
        } catch {
          return null
        }
      }, [sessionId])

      React.useEffect(function subscribeFeed() {
        if (!feed || typeof feed.subscribe !== 'function') return undefined
        let live = true
        const dispose = feed.subscribe(function onChange() { if (live) bump() })
        bump() // 补上渲染与订阅之间的空窗。
        return function cleanup() {
          live = false
          try { if (typeof dispose === 'function') dispose() } catch { /* 宿主已释放 */ }
        }
      }, [feed])

      let snapshot = null
      try { snapshot = feed ? feed.getSnapshot() : null } catch { snapshot = null }
      const receipts = React.useMemo(function collect() {
        return collectReceipts(snapshot ? snapshot.entries : [], sessionId)
      }, [snapshot, sessionId])
      const supervisor = detectSupervisorSession(receipts) === true
      // 面板扫描也登记主管会话（与 match 的重放登记互为兜底）。
      if (supervisor) markSupervisor(sessionId)
      // 面板历史 = 回执 + 宿主原生通知（仅主管会话）；通知队列仍只用回执，原生通知不弹。
      const panelReceipts = React.useMemo(function mergePanel() {
        if (!supervisor) return receipts
        const notices = collectHostNotices(snapshot ? snapshot.entries : [], sessionId)
        if (notices.length === 0) return receipts
        return receipts.concat(notices).sort((a, b) => a.seq - b.seq)
      }, [receipts, snapshot, sessionId, supervisor])

      React.useEffect(function trackReceipts() {
        if (!supervisor) return
        const seen = seenSetFor(sessionId)
        const switching = sessionRef.current !== sessionId
        sessionRef.current = sessionId
        if (switching) {
          // 挂载/会话切换：清空通知队列，历史回执登记为已见，绝不补弹（含 F5/remount）。
          setToasts(function clear() { return [] })
          for (const receipt of receipts) seen.add(receiptKey(receipt))
          return
        }
        // 仅挂载后到达的新 live 回执才可能弹出。
        const fresh = receipts.filter(receipt => !seen.has(receiptKey(receipt)))
        if (fresh.length === 0) return
        for (const receipt of fresh) seen.add(receiptKey(receipt))
        const popping = fresh.filter(receipt => receipt.kind === 'callback' && TERMINAL.has(normStatus(receipt.status)))
        if (popping.length === 0) return
        const now = Date.now()
        setToasts(previous => enqueue(previous, popping.map(receipt => ({
          id: receiptKey(receipt), status: normStatus(receipt.status), text: receipt.raw,
        })), now))
      }, [receipts, sessionId, supervisor])

      React.useEffect(function positionLayer() {
        const update = function update() {
          const anchor = anchorRef.current
          if (!anchor || typeof window === 'undefined') return
          setLayerStyle(computeLayerPosition(anchor.getBoundingClientRect(), window.innerWidth, window.innerHeight))
        }
        update()
        if (typeof window === 'undefined') return undefined
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        return function cleanup() {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }, [expanded, toasts, supervisor])

      /**
       * 外点关闭：面板展开期间在 document 捕获阶段监听 pointerdown/keydown（Esc）。
       * 命中面板、浮层（toast）或触发按钮时不关闭——按钮由 onClick 走 toggle 语义。
       * 依赖 [expanded]：收起/卸载时 effect cleanup 精确解绑，多实例互不影响。
       */
      React.useEffect(function dismissOutside() {
        if (!expanded || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onPointerDown = function onPointerDown(event) {
          const target = event.target
          if (!target || typeof target.nodeType !== 'number') return
          const anchor = anchorRef.current
          const layer = layerRef.current
          if (anchor && anchor.contains(target)) return
          if (layer && layer.contains(target)) return
          setExpanded(false)
        }
        const onKeyDown = function onKeyDown(event) {
          if (event.key !== 'Escape' && event.key !== 'Esc') return
          if (event.defaultPrevented) return
          event.stopPropagation()
          setExpanded(false)
          const anchor = anchorRef.current
          if (anchor && typeof anchor.focus === 'function') anchor.focus()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return function cleanup() {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [expanded])

      const dropToast = React.useCallback(function dropToast(id) {
        setToasts(function remove(previous) { return previous.filter(function keep(item) { return item.id !== id }) })
      }, [])

      const onBadgeClick = React.useCallback(function onBadgeClick() {
        setExpanded(function toggle(value) { return !value })
      }, [])

      const toggleReceipt = React.useCallback(function toggleReceipt(key) {
        setOpenIds(function toggle(previous) { return { ...previous, [key]: !previous[key] } })
      }, [])

      // 普通会话（启发式未识别为主管）不渲染任何入口/浮层。
      if (!supervisor || typeof document === 'undefined' || !document.body) return null

      // 入口本身留在标题栏槽内；只有提示和回执面板 Portal 到 body。
      const badge = h('button', {
        key: 'badge',
        ref: anchorRef,
        type: 'button',
        className: PLUGIN_ID + '-badge',
        'data-supervisor-envelope-badge': '',
        'aria-expanded': expanded ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        title: '主管回执',
        onClick: onBadgeClick,
      },
        h('span', { className: 'badge-icon', 'aria-hidden': 'true' }, '✉'),
        ' ',
        h('span', { className: 'badge-label' }, '回执'))

      const children = []
      for (const item of toasts.slice(0, MAX_VISIBLE)) {
        children.push(h(EnvelopeToast, {
          key: `toast:${item.id}`, item, onDone: dropToast,
          onOpen() { setExpanded(true) },
        }))
      }
      if (expanded) {
        children.push(h(ReceiptPanel, {
          key: 'panel', sessionId, receipts: panelReceipts, openIds, onToggle: toggleReceipt, panelRef,
        }))
      }

      return h(React.Fragment, null,
        badge,
        ReactDOM.createPortal(
          h('div', {
            ref: layerRef,
            className: PLUGIN_ID + '-layer',
            'data-supervisor-envelope-layer': '',
            'data-session': sessionId,
            style: layerStyle,
          }, children),
          document.body,
        ))
    }

    /** 当前生效的服务（apply 时写入；组件按 sessionId 取 binding，绝不共享 store）。 */
    let sessionsRef = null
    function getSessions() {
      if (sessionsRef === null) throw new Error('sessions unavailable')
      return sessionsRef
    }

    function install(scope) {
      const slots = scope && scope.slots
      const ui = scope && scope.uiConversation
      const sessions = scope && scope.sessions
      if (!slots || !ui || !ui.events || !sessions) {
        console.error('[' + PLUGIN_ID + '] missing slots / uiConversation / sessions services; envelope disabled')
        return
      }
      sessionsRef = sessions

      if (typeof scope.effect === 'function') {
        scope.effect(mountStyle, PLUGIN_ID + ': envelope styles')
      } else {
        mountStyle()
      }

      const registerAll = function registerAll() {
        const disposers = []
        try {
          // 关键：exclusive + target:'chat'。claim 隐藏原始回调文本；
          // buildViewNode 产出分割线节点（running 也产出，通知另行按终态过滤）。
          disposers.push(ui.events.register({
            kind: CHAT_KIND,
            target: 'chat',
            match: function match(event) {
              const receipt = readReceipt(event)
              if (receipt !== null) {
                // 回执只投递到主管会话：见到即登记，供后续宿主原生通知的首帧 claim。
                markSupervisor(event && event.sessionId)
                return { id: receipt.id, role: 'start', exclusive: true }
              }
              const notice = readHostNotice(event)
              return notice === null ? null : { id: notice.id, role: 'start', exclusive: true }
            },
            start: function start(_context, match) {
              const receipt = readReceipt(match.event) || readHostNotice(match.event)
              return {
                id: match.id,
                seq: receipt ? receipt.seq : 0,
                status: receipt ? receipt.status : '',
              }
            },
            update: function update(context) { return context.state },
            publication: function publication() { return 'immediate' },
            buildViewNode: function buildViewNode(context) {
              const state = context.state
              if (!state) return null
              return {
                key: context.key,
                kind: DIVIDER_KIND,
                id: context.id,
                target: 'chat',
                anchorSeq: state.seq,
                location: context.start && context.start.location ? context.start.location : { kind: 'unresolved' },
                // groupTree:'turn' —— 节点留在本回合主流、process 折叠区之外。
                // 宿主依据：group-tree.ts:35 isAtOrOutside(node,'turn') 要求 groupTree 已定义；
                // ChatNodeSeat.tsx:85-91 processMember 需 !isAtOrOutside(node,'turn')。
                // 缺省时历史重放/切回会话后（turn 已完成、foldCompletedTurns）分割线被折进
                // 已完成回合的 process 折叠区而“消失”；live 时因 liveProcess→alwaysOpen 才可见。
                // 不用 'input'（interleaved 会撑开整个回合）也不用 'exchange'（会另开交换组）。
                groupTree: 'turn',
                visibility: 'visible',
                data: { seq: state.seq, status: state.status || 'unknown' },
              }
            },
          }))
        } catch (error) {
          console.error('[' + PLUGIN_ID + '] chat definition failed:', error)
        }
        try {
          // keyed 渲染器：ChatNodeSeat 按 node.kind 分发到本组件（官方同款注册范式）。
          slots.inject(CHAT_NODE_SLOT, function registerDivider() {
            return slots.register({ name: CHAT_NODE_SLOT, key: DIVIDER_KIND }, ReceiptDivider)
          })
        } catch (error) {
          console.error('[' + PLUGIN_ID + '] divider renderer failed:', error)
        }
        return function disposeAll() {
          for (const dispose of disposers) {
            try { dispose() } catch { /* 已释放 */ }
          }
        }
      }

      if (typeof scope.effect === 'function') {
        scope.effect(registerAll, PLUGIN_ID + ': conversation definitions')
      } else {
        registerAll()
      }

      slots.inject(SLOT_KEY, function registerEntry() {
        return slots.register({
          name: SLOT_KEY,
          id: ENTRY_ID,
          // 更小值保证本入口排在标题栏其他按钮左侧；这是本插件唯一的入口。
          order: -10,
          // 兜底通道：session 作用域内按会话调用，返回值并入组件 props。
          inject: function inject(sessionId) {
            return { envelopeSessionId: typeof sessionId === 'string' ? sessionId : '' }
          },
        }, EnvelopeHost)
      })
    }

    return {
      name: PLUGIN_ID,
      apply(ctx) {
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['slots', 'uiConversation', 'sessions'], function onScope(scope) {
              try {
                install(scope)
              } catch (error) {
                console.error('[' + PLUGIN_ID + '] install failed:', error)
              }
            })
          } else {
            install(ctx)
          }
        } catch (error) {
          console.error('[' + PLUGIN_ID + '] apply failed:', error)
        }
      },
    }
  },
})