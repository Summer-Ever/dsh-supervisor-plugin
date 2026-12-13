# 子代理回执「小信封」总设计

- 状态：**设计 v1**（2026-12-12），本文只做设计，不含实现代码。
- 产出：`callback-envelope-design` 子代理（session `adefb1ef-c23d-4126-9204-dd49b1104682`）。
- 关联文档：
  - 视觉 / 动效 / 并发规格：`<DSH_WORKSPACE>\docs\ENVELOPE-UI-SPEC.md`（v1，555 行，本文不复制全文，只引用结论与常量）。
  - 投递链路核验：`<DSH_WORKSPACE>\docs\ENVELOPE-DELIVERY.md`（**主管转述**，本会话未逐行复读）。
- 证据路径约定：
  - `ASAR` = `<DSH_INSTALL>\resources\app.asar\dsh\node_modules\@deepseek-ai\`
  - 解压副本 = `<DSH_WORKSPACE>\tmp\asar-extract\`
  - 下文 `ASAR\<pkg>\src\...:行号` 均为**本会话只读核验过**的文件与行号；标注「主管转述」的条目来自主管 / 宿主专家的核验结论，本会话未逐行复读。

---

## 1. 推荐方案（一段话）

**回调的消息形态完全不动**（仍是 `role=user` 的 `user/message` 持久事件，`<supervisor-callback>` 文本块、两行摘要与截断上限一律不改，模型照旧读到 childId / 状态 / 任务 / 完整结果摘要），只做两件事：

1. **宿主侧一行**：把这条消息的 `source.kind` 从 `'user'` 改成 `'supervisor-callback'`（`dsh-supervisor\src\notify.mjs:9-16` 的 `makeUserMessage`）。
2. **客户端侧新增一个 client 半插件**（参考 `dsh-subagent-sort` 范式）：
   - 注册一个 **exclusive 的 `target:'chat'` 节点定义**，`buildViewNode: () => null`，把这条消息从聊天流里彻底摘掉（不产生任何聊天行、不挂载渲染器）；
   - 注册一个**自定义 view target `supervisor-envelope`**，按会话承载信封数据；
   - 把信封组件挂在 **session 级 list 槽 `conversation.session.header.utilities`** 上（组件 props 带 `sessionId`），组件内部用 `position: fixed` + `createPortal(..., document.body)` 在**会话区左上角**弹出小信封、停留后淡出；
   - 同一个槽位再放一个常驻「小信箱」图标，负责展开完整原文。

并发按 UI 规格执行：**最多 3 条纵向堆叠 + 队列 6 条 + 1.5s 内 ≥5 条合并为计数信封**，任何时刻不遮挡正文、不刷屏。

> 关键纠偏（两条，都是实机语义）：
> - **不能用 `hidden` 节点触发信封**：`chat-snapshot-builder.ts:857` 对 `visibility !== 'visible'` 且非 `assistant-step` 的节点直接返回 `EMPTY_CONTRIBUTION`，渲染器根本不会挂载。必须「节点 visible 但 `buildViewNode` 返回 `null`」，或「渲染器返回 `null`」。
> - **不能用 `shell.overlay` 做数据隔离**：它是 `kind:'list', scope:'root'`（`ASAR\dsh-client-ui-layout\src\client\index.ts:107`、`:200`），`renderSlot('shell.overlay', {})` 不传任何 props（`AppFrame.tsx:281`），拿不到 `sessionId`，多会话会串台。UI 规格里选它只是**视觉参考**，实现必须走 session 级槽 + fixed portal。

---

## 2. 架构图

```
┌──────────────────────────── 宿主（Node） ────────────────────────────┐
│ 子代理 supervisor_report(outcome, summary, details)                  │
│        │                                                            │
│        ▼                                                            │
│ dsh-supervisor/index.js  formatCallback()  ──►  src/notify.mjs:79-93│
│   （<supervisor-callback> 文本块；task≤300 / summary≤6000，两行摘要） │
│        │                                                            │
│        ▼  makeUserMessage()  src/notify.mjs:9-16                    │
│   { role:'user', content:[{type:'text',text}],                      │
│     source:{ kind:'supervisor-callback' } }   ← 本设计唯一宿主改动   │
│        │                                                            │
│        ▼  deliverToAgent()  src/notify.mjs:26-48                    │
│   running → agent.steer / idle → agent.followup / 兜底 agent.inject │
└────────┼────────────────────────────────────────────────────────────┘
         ▼
┌──────────────────── 持久会话事件（模型通道） ────────────────────────┐
│ dsh-agent-loop/src/agent.ts:470-485                                 │
│   → session.append('user/message', message, {surfaceOp:'append'})   │
│   ⇒ 模型在上下文里读到完整回调（与今天完全一致）                      │
│   ⇒ 会话历史留痕、可被压缩摘要（与今天完全一致，无回归）             │
└────────┼────────────────────────────────────────────────────────────┘
         ▼  客户端 SessionEventWindow（events.ts:109-117）
┌──────────────────── 客户端（浏览器） ────────────────────────────────┐
│ uiConversation（assembly.ts:203-232，root 级、每 session 一个 binding）│
│                                                                     │
│  ① events.register(defA)  kind:'supervisor-callback-hidden'         │
│     target:'chat'  match → {id, role:'start', exclusive:true}       │
│     buildViewNode: () => null      ⇒ 聊天流里不产生任何行            │
│     （claims 让 chat 的 input-message 非 exclusive 定义被跳过，       │
│       assembler.ts:606；其它 target 的定义照常收到事件）             │
│                                                                     │
│  ② events.register(defB)  kind:'supervisor-callback-envelope'       │
│     target:'supervisor-envelope'  buildViewNode → 信封数据节点      │
│  ③ views.register({ target:'supervisor-envelope', create })         │
│     view-registry.ts:10-19                                          │
│        │                                                            │
│        ▼  binding(sessionId).target('supervisor-envelope')          │
│           assembly.ts:57-105 / :255-282（按会话隔离）                │
│                                                                     │
│  ④ slots.inject('conversation.session.header.utilities', …)         │
│     slots.ts:260-264（list / session，props 带 sessionId）           │
│        │                                                            │
│        ├─► <EnvelopeHost>  createPortal(document.body) + fixed       │
│        │     锚点：[data-conversation-session="<id>"] 左上角        │
│        │     （ConversationContent.tsx:195）                        │
│        │     弹出 180ms → 停留 4000ms → 淡出 240ms                  │
│        │                                                            │
│        └─► <MailboxButton> 常驻小信箱图标 + 未读计数                 │
│              点击 → portal 面板，列出本会话全部回调完整原文           │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 3. 问题 A：模型从哪里拿到回调内容？

### 结论：**通道 1（消息仍在上下文、UI 对人类隐藏）**，宿主只改 `source.kind` 一个字段。

| 通道 | 模型能读到 | 人类是否看到 | 压缩/折叠 | 会话历史留痕 | 实现风险 |
| --- | --- | --- | --- | --- | --- |
| **1. 消息保留 + UI 隐藏（推荐）** | ✅ 与今天完全一致 | ❌ 客户端摘掉聊天行 | 与今天一致（压缩时按普通 user 消息摘要） | ✅ 持久 `user/message` 事件 | 低：宿主一行 + 客户端两个定义 |
| 2. `systemPrompt.section` 注入 | ✅ 每步 assemble 重算 | ❌ 不产生消息 | 不受压缩影响（每轮重算），但**是快照不是日志**，模型分不清新旧 | ❌ 不留事件痕迹 | 中：内容变化会重算 system prompt、打掉前缀缓存；语义上把事件塞进 prompt |
| 3. `systemPrompt.context()` / runtime-context | ✅ | ❌ 不产生 user 气泡，但 chat 会渲染成灰色 `context` 行（**仍可见**） | 快照变化时重新投影 | ✅ 仍是 `user/message`（`source.kind='runtime-context'`） | 中：不满足「不进对话流」，且语义被运行时状态占用 |
| 4. 工具结果 | ❌ 被动到达无法触发工具调用 | ❌ | — | — | 高：不可行 |
| 5. 自定义事件类型（如 `supervisor/callback`） | 未核验 | ❌ | 未核验 | 未核验 | 高：需注册事件类型、持久化回放与 LLM 投影都要改 |

### 通道 1 的证据链

- **消息进入模型上下文（不变）**：`ASAR\dsh-agent-loop\src\agent.ts:470-485` —— inject / steer / followup 产生的一切非 `runtime-context` 消息都 `this.session.append('user/message', message, { surfaceOp: 'append' })`，即持久事件。
- **`source.kind` 可自定义且不崩**：
  - `ASAR\dsh-llm\src\message.ts:110-116` `MessageSourceMap` 注释明写「Merge-extensible sum type — each producer declares its own `kind` in its own module」。
  - `ASAR\dsh-session\src\index.ts:337-382` `assertMessageEventShape` 对 `user/message` 只要求 `source` 是对象且 `kind` 为非空字符串（否则 `throw new Error('${subject} message has invalid source')`），只对 system / assistant / tool 事件做 kind 白名单。
  - `ASAR\dsh-session\src\surface.ts:120-149` `deriveEventMessage` 对 `user/message` 直接 `return event.data`；`ASAR\dsh-session\src\index.ts:172-197` `adoptSessionEvent` 只做 `deepFreeze`。
  - DSH 自身先例：runtime-context 用自定义 kind（`ASAR\dsh-agent-loop\src\runtime-context.ts:160-181` + `agent.ts:471`）。
  - 主管转述补充：实时 append 走 `snapshotAppend`（`tmp\asar-extract\dsh-session\src\index.ts:521-537`）→ `createAppendEvent`（`:540-545`），不经过 seed/import 的严格校验；jsonl 回放按事件类型准入（`dsh-session-persistence-jsonl\src\format.ts:478-514`）；llm 只改写 assistant 的 source（`dsh-llm\src\index.ts:1042-1056`）。
- **只改宿主、不改客户端的后果（必须叠加客户端定义）**：`ASAR\dsh-client-ui-chat\src\client\conversation-nodes\message.ts:84-140`，`messageDefinition` 对 `user/message` 返回**非 exclusive** 的 `{ id, role:'start' }`，且 `source.kind !== 'user'` 分支走 `contextMessage` → 渲染成灰色 `context` 行，**仍然可见**。所以「不进对话流」必须由客户端 exclusive 定义完成。
- **exclusive 抢占语义**：`ASAR\dsh-client-ui-conversation\src\client\contract\conversation.ts:12-22` —— 「Claim this event on the Definition's target: no other Definition of the same target receives it, and that target's unmatched-event fallback does not run. Definitions of other targets and Definitions without a target still receive it.」实现见 `ASAR\dsh-client-ui-conversation\src\client\conversation\assembler.ts:555-624`：先解析 claims，再在 `:606` 用 `if (target !== undefined && result.exclusive !== true && claims?.has(target) === true) continue` 跳过同 target 的非 exclusive 定义；两个 exclusive 抢同一 target 才抛错（`:594-600`）。
  - ⇒ `inbox-next-step` / `inbox-next-turn`（`ASAR\dsh-client-ui-chat\src\client\conversation-nodes\inbox.ts:120-147`，target 分别是 `next-step` / `next-turn`）**照常收到回调事件**，turn 记账不受影响；只有 `chat` target 上的 `input-message` 被跳过。
- **定义必须成对声明**：`ASAR\dsh-client-ui-conversation\src\client\conversation\event-registry.ts:111-118` `assertDefinitionTarget`：`if ((definition.target === undefined) !== (definition.buildViewNode === undefined)) throw new Error('conversation Definition "${definition.kind}" must declare target and buildViewNode together')`。所以隐藏定义也要写 `target:'chat'` + `buildViewNode: () => null`。
- **节点定义拿不到 sessionId**：`ASAR\dsh-client-ui-conversation\src\client\contract\conversation.ts:169-177` `ConversationNodeContext` 只有 `key / kind / id / matches / start / state / current`，`start` / `buildViewNode` 是全局定义、按 per-session assembler 调用。**因此不能用模块级全局 store 传数据给浮层**（多会话会串），必须走自定义 view target（见问题 D）。

### 兜底通道（可选，不进 MVP）

保留一条 `systemPrompt.section` 摘要（`dsh-supervisor\index.js:784-785` 已有注入点）：当客户端半插件未加载 / 渲染失败时，模型仍能从 prompt 里看到「本会话有 N 条未处理回调」。**默认不启用**，因为它会打掉 system prompt 前缀缓存，且与「消息已在上下文」重复。

---

## 4. 问题 B：人类怎么「展开看原文」？

**入口：与信封同一个 session 级 list 槽里的常驻「小信箱」图标 + 未读计数；点击后就地展开面板（portal 到 body），列出本会话全部回调的完整原文。**

- 挂载点：`conversation.session.header.utilities`（`ASAR\dsh-client-ui-conversation\src\client\contract\slots.ts:260-264`，`kind:'list', scope:'session'`）。已有同类注册者：`ASAR\dsh-client-ui-jobs\src\client\index.ts:30-56`（id `job-list`，`order: 20`）。
- 数据来源：**同一个自定义 view target `supervisor-envelope` 的快照**（`binding(sessionId).target('supervisor-envelope')`），与信封共用一份数据，不额外读事件源。
- 原文 = 该 `user/message` 事件的完整 `content[].text`（模型读的就是同一份），面板里按「下属会话 / 状态 / 任务 / 结果摘要 / details / 建议动作」分段渲染。**不改动摘要截断上限、不拆分回调、不提高上限**——信封上永远只显示两行摘要，全文只在面板里。
- 与「淡出」共存：信封淡出只影响浮层；信箱图标常驻、计数保持，直到用户点开面板逐条看过（已读状态先放内存，刷新后清零——见风险）。
- 历史深度限制：面板只能列**当前已加载事件窗口**内的回调（`ASAR\dsh-api-session-controller\src\client\contract\events.ts:109-117` `SessionEventWindow { entries; hasMore; revision; change }`）；更早的回调需要用户向上滚动加载后再看。

---

## 5. 问题 C：并发回执怎么处理？

**策略：堆叠（≤3）+ 排队（≤6）+ 突发合并计数 + 悬停暂停。** 常量以 `docs\ENVELOPE-UI-SPEC.md` 为准，本节只列结论：

| 场景 | 表现 |
| --- | --- |
| 1 条 | 单个信封：入场 180ms → 停留 4000ms → 淡出 240ms，**总可见 4420ms** |
| 3 条同时 | 三个信封纵向堆叠，间距 6px，互不遮挡；最上面一个锚在会话区 `left+16px / top+8px` |
| 5 条（1.5s 内） | **合并为 1 个计数信封**（标题形如「5 个子代理已回执」），不出现 5 个独立信封；聚合态停留 6000ms |
| 10 条同时 | 屏幕上任何时刻**最多 1 个信封**（聚合态），标题「10 个子代理已回执」 |
| 连续回执 | 上一条淡出结束（DOM 移除）后 **120ms** 再让下一条入场，避免闪烁；队列上限 6，超出部分并入聚合计数 |
| 悬停 / 聚焦 | 整组计时**立即暂停**；移出后恢复，`remaining = max(700ms, pausedRemaining)`（不重置为满值）；悬停超过 30s 不自动关闭 |
| 减少动效 | 无位移 / 缩放；0ms 入场 + 100ms 纯淡出 |
| 不打断聊天 | 容器 `pointer-events: none`，只有信封本体 `auto`；不抢焦点、不新增消息节点、不改滚动位置 |

**状态机（每条信封）**：`queued → entering(180ms) → holding(4000/6000ms) ⇄ paused(hover) → exiting(240ms) → removed`
**组级**：`idle → active(≤3 可见) → queued(≤6) → aggregated(≥5 in 1.5s) → idle`

**聚合配色优先级**：`error > need-approval > running > done`（取组内最高优先级）。

---

## 6. 问题 D：宿主的真实约束（API 签名）

### D1. 渲染链路与可注册扩展点

| 环节 | 位置 | 签名 / 语义 |
| --- | --- | --- |
| 事件定义注册 | `ASAR\dsh-client-ui-conversation\src\client\conversation\event-registry.ts:13-35` | `class ConversationEventRegistry extends ConversationDefinitionRegistry<ConversationNodeDefinition>`；`register(definition: ConversationNodeDefinitionInput): () => void`；重复 kind 抛 `conversation Definition "<kind>" is already registered` |
| 定义契约 | `ASAR\dsh-client-ui-conversation\src\client\contract\conversation.ts:213-276` | `ConversationNodeDefinition<State>`：`kind; target?; match(event: SessionEventLike): ConversationMatchResult \| null; start(context, match, reader): State; update(context, match): State; publication?(match); buildLocationData?(…); buildViewNode?(context): ConversationViewNode \| null` |
| 输入形态 | 同文件 `:284-289` | `ConversationNodeDefinitionInput` = 去掉 `match` 后，`match` 可为 `ConversationMatchHandler \| Readonly<Record<string, ConversationMatchHandler>>` |
| 匹配结果 | 同文件 `:12-22` | `ConversationMatchResult { id: string; role: 'start' \| 'update'; exclusive?: true }` |
| 上下文 | 同文件 `:169-177` | `ConversationNodeContext<State> { key; kind; id; matches; start; state; current }` —— **无 sessionId** |
| 成对断言 | `event-registry.ts:111-118` | `target` 与 `buildViewNode` 必须同时声明或同时省略 |
| 抢占 | `ASAR\dsh-client-ui-conversation\src\client\conversation\assembler.ts:555-624` | exclusive 抢占同 target；`:606` 跳过同 target 非 exclusive；双 exclusive 抛错 |
| 自定义 view target | `ASAR\dsh-client-ui-conversation\src\client\conversation\view-registry.ts:10-19` | `register(definition: ConversationViewDefinition): () => void`；key = `definition.target`；重复抛 `conversation view target "<t>" is already registered` |
| view 定义契约 | `contract\conversation.ts:316-333` | `ConversationViewDefinition<Node, Snapshot> { target: string; toolCallFocus?(callId): string; create(): ConversationViewBuilder<Node, Snapshot>; isActive?(snapshot): boolean }` |
| view builder | 同文件 `:287-305` | `ConversationViewBuilder { readonly empty: Snapshot; replace(input:{nodes; timeline; changedTurns?}): Snapshot; apply(input:{upserts; timeline; changedTurns?}): Snapshot; groupInput?(); publish?() }` |
| 快照读取 | `ASAR\dsh-client-ui-conversation\src\client\conversation\assembly.ts:57-105` | `ConversationBinding { snapshot: ObservableSnapshot<ConversationSnapshot>; openTurn; activate(target: string): void; target<T>(target): ObservableSnapshot<ConversationViewSnapshotMap[T] \| undefined> }`（首次 subscribe 自动 activate；`getSnapshot: () => views.get(target)`） |
| 按会话取 binding | 同文件 `:255-282` | `binding(source: SessionBinding \| SessionId): ConversationBinding`；未知 / 非活跃 session 抛 `uiConversation.binding: unknown session "…"` / `inactive session "…"` |
| 服务本体 | 同文件 `:203-232` | `class UiConversation extends Service`，`readonly events: ConversationEventRegistry` + views + groups；`events` 是 **root 级、全 session 共享**，disposer 生命周期绑在 ui-conversation 自己的 ctx ⇒ **第三方必须自己 `ctx.effect` 或保存 disposer 清理** |
| 节点渲染器 | `ASAR\dsh-client-ui-chat\src\client\chat\register-node-renderers.ts:27-90` | `ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name:'conversation.chat.node', key:'<kind>', locale:NS, … }, Component))` |
| hidden 节点不挂载 | `ASAR\dsh-client-ui-chat\src\client\conversation-nodes\chat-snapshot-builder.ts:857` | `if (raw.visibility !== 'visible' && node.kind !== 'assistant-step') return EMPTY_CONTRIBUTION` |
| chat view 定义 | 同文件 `:1232-1243` | `chatViewDefinition: ConversationViewDefinition<…> { target:'chat', create: () => new ChatSnapshotBuilder(), isActive }` → `ctx.uiConversation.views.register(chatViewDefinition)` |
| chat 节点构造 | `ASAR\dsh-client-ui-chat\src\client\conversation-nodes\common.ts:44-73` | `chatNode(context, kind, anchorSeq, data, { location?, visibility?, groupTree? })`（`ChatNodeKind` 是 ui-chat 的封闭联合，第三方新增 kind 需声明合并 → **本设计改用 `buildViewNode: () => null`，不新增 chat kind**） |

### D2. 「当前会话是不是主管会话」

**客户端没有任何 supervisor 概念**：在 `ASAR\dsh-client-ui-*\src\client\**` 全量 grep `supervisor` 只命中 `ASAR\dsh-client-ui-sidebar-files\src\client\face.ts:54` 的一句无关注释。⇒ 只能由插件自己判定，两条路：

1. **推荐**：客户端不看「是不是主管会话」，只看「本会话事件里有没有 `source.kind === 'supervisor-callback'`（或文本以 `<supervisor-callback>` 开头）的 `user/message`」。有就挂信封 / 信箱，没有就什么都不渲染——天然按会话隔离，零额外状态。
2. 备选（未核验）：宿主在 systemPrompt 注入或会话元数据里带标记，客户端读取。

### D3. 监听新回调到达

| 方式 | 稳定性 | 说明 |
| --- | --- | --- |
| **自定义 view target 快照订阅（推荐）** | 最稳 | `binding(sessionId).target('supervisor-envelope').subscribe(listener)`（`assembly.ts:57-105`）；数据由引擎按会话增量推送（`assembly.ts:107-152` `accept` 处理 replace / prepend / append / settle-assistant），与 UI 无关 |
| 直接订阅 session 事件源 | 稳（备选，API 名未核验） | `SessionEventSource = ObservableSnapshot<SessionEventWindow>`（`ASAR\dsh-api-session-controller\src\client\contract\events.ts:109-117`），`MutableSessionEventSource` 提供 `getSnapshot / subscribe / replace / prepend / append`（`:120-170`）；`SessionBinding { sessionId; session; eventSource; ctx }`（`ASAR\dsh-api-session-controller\src\client\sessions\service.ts:112-119`）。**如何用 sessionId 取到 SessionBinding，本会话未核验** |
| DOM MutationObserver | 最差，仅兜底 | 与渲染实现耦合、虚拟滚动下不稳 |

### D4. 能否「不产生会话消息」让模型收到内容？

**不能（在不牺牲可靠性的前提下）。** 所有能让模型读到的通道最终都要落成 `user/message` 事件或 system prompt 文本：

- `systemPrompt.section`：不产生消息，但每步 assemble 重算（主管转述：`tmp\asar-extract\dsh-system-prompt\src\index.ts:53-66`、`:669`），内容随回调变化会打掉前缀缓存；且是快照不是日志。
- `systemPrompt.context()` / runtime-context：**仍然产生 `user/message`**（`ASAR\dsh-agent-loop\src\runtime-context.ts:160-181`），且 chat 会渲染成灰色 `context` 行。
- 工具结果：被动到达无法触发。

⇒ **推荐保留消息、只做 UI 隐藏**：模型读到的与今天逐字一致，风险最低。

### D5. 挂载点（组件落在哪里）

| 槽 | 声明 | 结论 |
| --- | --- | --- |
| `conversation.session.header.utilities` | `slots.ts:260-264`，`kind:'list', scope:'session'` | ✅ **本设计采用**。渲染点 `ASAR\dsh-client-ui-conversation\src\client\skeleton\ConversationSession.tsx:210` |
| `conversation.session.header.actions` | `slots.ts:254-258`，list / session | ✅ 备选（`ConversationSession.tsx:206`；已有 `dsh-client-ui-jobs` 占 `order: 20`） |
| `conversation.session.header.corner` | `slots.ts:277-282`，**single** / session | ❌ 已被侧栏 ExpandButton 占用 |
| `conversation.header.leading` | `slots.ts:266-271`，**single / root** | ❌ 无 sessionId，且会被后续插件顶掉 |
| `shell.overlay` | `ASAR\dsh-client-ui-layout\src\client\index.ts:107`、`:200`，**root** list | ❌ 数据会串台；仅作视觉参考（`AppFrame.tsx:281` `renderSlot('shell.overlay', {})` 不传 props；`:328` `<div className={css.overlayLayer} data-shell-overlay>`） |
| `conversation.session` / `conversation.view` | `slots.ts:371` single、`:285` list | ❌ 前者不能加 entry，后者每个 entry 会变成会话页签 |

**信封定位**：`position: fixed` + `createPortal(…, document.body)`，锚点取 `[data-conversation-session="<sessionId>"]` 的 `getBoundingClientRect()` 左上角（该属性由 `ASAR\dsh-client-ui-conversation\src\client\skeleton\ConversationContent.tsx:195` 输出），偏移 `left+16px / top+8px`。

**sessionId 是否真的到组件 props**：`slots.ts:31` 出现 `sessionHeader: { readonly sessionId: SessionId }`；session 级槽的 `inject` 工厂确实收到 `sessionId`（`ASAR\dsh-client-ui-agent-team\src\client\mount.ts:52-58` 的 `inject: (sessionId) => …`）；`ASAR\dsh-client-ui-jobs\src\client\JobListAction.tsx:44` 用 `PropsRuntime<'conversation.session.header.actions'>`。**但 `ConversationHeaderActionOwnerProps` 是 marker（`slots.ts:421-426`，`children?: never`），组件侧具体字段名本会话未逐行核验 → 列为探针项**（见风险 R3）。

---

## 7. 信封 UI 规格（摘要，完整版见 `docs\ENVELOPE-UI-SPEC.md`）

| 项 | 值 |
| --- | --- |
| 位置 | 会话区左上角，`left+16px / top+8px`（相对 `[data-conversation-session]`） |
| 尺寸 | 宽 `268px`（`max-width: calc(100% - 32px)`），单条高 `40px`，聚合态 `52px` |
| 内边距 / 圆角 | `9px 10px 9px 9px`；信封 `12px`、图标盒 `20×20 / 6px` |
| 堆叠 | 纵向，`gap: 6px`；最多 3 条可见 |
| 摘要 | **严格两行**：标题 `13px/18px 600` 单行 ellipsis + 副标题 `12px/16px` 单行 ellipsis；全文只在信箱面板里 |
| 底色 | 亮：`color-mix(in srgb, var(--dsw-alias-bg-layer-1,#fff) 88%, transparent)`；暗：`color-mix(in srgb, var(--dsw-alias-bg-layer-2,#1f2023) 90%, transparent)`；`backdrop-filter: blur(12px) saturate(1.15)` |
| 边框 / 阴影 | `1px solid var(--dsw-alias-border-l2)`；`0 1px 2px rgb(0 0 0/4%), 0 6px 20px rgb(0 0 0/10%)`（暗色另取） |
| 状态配色 `--env-accent` | `done` → `--dsw-alias-state-success-primary`；`running` / `resumed` → `--dsw-alias-brand-primary`；`need-approval` → `--dsw-alias-state-warn-primary`；`blocked` / `error` / `stalled` / `aborted` → `--dsw-alias-state-error-primary` |
| 聚合优先级 | `error > need-approval > running > done` |
| 动画 | 入场 `180ms cubic-bezier(.16,1,.3,1)`（opacity 0→1、translateY -6→0、scale .98→1）；停留 `4000ms`（聚合 `6000ms`）；淡出 `240ms cubic-bezier(.4,0,1,1)`（opacity 1→0、translateY 0→-4，淡出即 `pointer-events:none`）；出队晋升延迟 `120ms`；堆叠重排 FLIP `180ms` |
| 悬停 | 整组暂停；恢复 `remaining = max(700ms, pausedRemaining)`；>30s 不自动关闭 |
| 减少动效 | 0ms 入场、100ms 淡出、无位移 / 缩放 |
| 点击 | 就地展开列表（不跳页、不打断输入框焦点） |
| 命中 | 容器 `pointer-events: none`，仅信封本体 `auto`；不抢焦点、不改滚动位置 |

> 与 UI 规格的唯一偏离：**挂载点从 `shell.overlay` 改为 `conversation.session.header.utilities` + fixed portal**（原因见 §1 / §6 D5）。视觉尺寸、动效、并发常量全部沿用。

---

## 8. 实现拆分

> 全部改动落在 `<DSH_WORKSPACE>\dsh-supervisor\`（宿主）与新增的 client 半插件文件；参考范式 `<DSH_WORKSPACE>\dsh-subagent-sort\`（`package.json` 的 `exports["./client"]`、`dsh.client: { platform:'web', immediately:true }`、`cordis.patch.yml`、`lib/client.js`、`locale/`、`scripts/verify-client.mjs`）。

### T0 — **最小可行版本（MVP）**：先看到信封弹出淡出

- **改**：`src/notify.mjs:9-16` `makeUserMessage` 的 `source` 改为 `{ kind: 'supervisor-callback' }`（**唯一宿主改动**；`formatCallback` 文本、截断、两行摘要一律不动）。
- **增**：`lib/client.js`（client 半插件入口）、`package.json` 增 `exports["./client"]` 与 `dsh.client`、`cordis.patch.yml`、`locale/zh.json` + `locale/en.json`、`scripts/verify-client.mjs`。
- **client.js 内容**：
  1. `ctx.uiConversation.events.register({ kind:'supervisor-callback-hidden', target:'chat', match, start, update, buildViewNode: () => null })`（`match` 对 `user/message` 且 `source.kind === 'supervisor-callback'` **或** `text.startsWith('<supervisor-callback>')` 返回 `{ id: String(event.data.id), role:'start', exclusive:true }`，其余返回 `null`）；
  2. `ctx.uiConversation.events.register({ kind:'supervisor-callback-envelope', target:'supervisor-envelope', … })` + `ctx.uiConversation.views.register({ target:'supervisor-envelope', create })`；
  3. `ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({ name, id:'supervisor-envelope', locale:NS }, EnvelopeHost))`；`EnvelopeHost` 用 `createPortal` + `position:fixed` 渲染信封，**先不做聚合、不做面板**；
  4. 所有 disposer 用 `ctx.effect` 托管（`events.register` 是 root 级、生命周期绑在 ui-conversation 的 ctx）。
- **依赖**：无（不依赖 T1/T2）。
- **验收**：
  1. 派发一个子代理并让其 `supervisor_report(done)`：聊天窗口**不再出现任何用户气泡 / 灰色 context 行**；
  2. 会话区左上角弹出一个小信封，4420ms 后完全消失；
  3. 主管模型下一轮仍能读到完整 childId / 状态 / 任务 / 完整结果摘要（用一句「复述上一条回调的 childId 和摘要首句」验证）；
  4. 客户端半插件加载失败时，宿主自动回退原文（失败安全）。

### T1 — 原文展开入口（小信箱）

- **改**：`lib/client.js` 增加 `MailboxButton`（同槽，id `supervisor-mailbox`）+ 面板组件（portal 到 body）。
- **增**：`locale/*.json` 文案；面板样式（CSS module 或注入 style）。
- **依赖**：T0 的 `supervisor-envelope` 快照。
- **验收**：信封淡出后点击信箱图标 → 面板列出本会话全部回调，行内可展开完整原文（含 details / 建议动作段）；未读计数在点开后清零；不打断输入框焦点。

### T2 — 并发调度器

- **增**：`lib/scheduler.js`（纯函数调度器：队列 / 堆叠 / 聚合 / 悬停暂停 / 减少动效）+ `scripts/test-scheduler.mjs`（假定时器用例）。
- **依赖**：T0。
- **验收**：3 条堆叠不遮挡；1.5s 内 5 条合并为 1 个计数信封；10 条屏幕最多 1 个；悬停暂停且恢复剩余时间 ≥700ms；减少动效下无位移；容器 click-through。

### T3 — 健壮性与隔离验证

- **增**：`scripts/verify-client.mjs` 覆盖：多会话同时回执互不串台；切换会话时信封不残留；插件卸载后无泄漏（disposer 生效）；`events.register` 重复 kind 抛错时的降级路径。
- **增**：宿主侧告警——若检测到本会话出现 `source.kind==='supervisor-callback'` 但客户端未注册视图（无法从宿主判定），至少在日志里记录一次。
- **依赖**：T0–T2。
- **验收**：两个会话各自派发子代理并同时回执 → 各自左上角只显示自己的信封；卸载插件后聊天流恢复为灰色 context 行（可接受的降级态）。

### T4 —（可选）打磨

暗色主题取色校验、i18n 全语言、`prefers-reduced-motion` 实测、与 P0-2（details + 建议动作段）解析器的分段渲染对齐。

---

## 9. 风险与未验证项

| # | 项 | 状态 | 影响 / 缓解 |
| --- | --- | --- | --- |
| R1 | exclusive 定义在真实会话中的行为（是否抛错、是否影响 turn 分组 / exchange 边界、是否影响「这一轮是谁触发的」呈现） | **未实机验证** | 最高风险。`inbox-next-step` / `inbox-next-turn` 在别的 target 上，不受 claims 影响（`conversation.ts:12-22`），但 chat 少了 input 行后 turn 视觉边界未验证。缓解：T0 验收第 1 条同时人工检查 turn 分组 |
| R2 | 回调在 idle 时走 `agent.followup` 会**开新一轮**（`src/notify.mjs:26-48`），此时 chat 没有 input 行会怎么呈现 | **未实机验证** | 可能出现「没有用户气泡的一轮」。缓解：若不可接受，改为在信封里提示，或退回保留一个极小的「系统回执」行 |
| R3 | `conversation.session.header.utilities` 组件 props 是否直接带 `sessionId`（`slots.ts:31` 有 `sessionHeader: { sessionId }`，但 OwnerProps 是 marker `children?: never`） | **未逐行核验** | 一行探针即可确认；否则退回用 `inject: (sessionId) => …` 工厂把 sessionId 注入组件 |
| R4 | 自定义 view target 的 `ConversationViewSnapshotMap` 类型增补 | 运行时无影响（JS 插件不做类型检查），**TS 侧未验证** | 若后续用 TS 重写，需 `declare module` 合并 |
| R5 | 压缩（compaction）后 `source.kind` 是否保留 | **未验证**（jsonl 回放准入已由主管核验） | 若压缩事件重建消息时丢 kind，客户端双判据（文本前缀）可兜底 |
| R6 | `[data-conversation-session]` 的几何是否已扣除会话头部 | **未验证** | 只影响 8px 绝对落点，不影响观感 |
| R7 | fixed portal 的 z-index 与窗口拖拽柄（70/71）、会话内模态（1100）的关系 | **未实测** | 取 UI 规格给的层级，实测后微调 |
| R8 | 未读 / 已读状态无持久化（放内存，刷新清零） | **设计取舍** | 可接受；若用户要求跨刷新保留，需要宿主侧存储（另立任务） |
| R9 | 只改宿主不改客户端时的降级态 = 灰色 `context` 行（仍可见） | **已核验**（`message.ts:84-140`） | 客户端半插件是硬依赖；加载失败时「不进对话流」不成立 |
| R10 | 主管转述的宿主侧行号（`tmp\asar-extract\dsh-session\src\index.ts:355-360/377/521-545`、`dsh-system-prompt\src\index.ts:53-66/669`、jsonl `format.ts:478-514`、`dsh-llm\src\index.ts:1042-1056`） | **本会话未逐行复读** | 与我核验的 `dsh-session\src\index.ts:337-382`（同一函数区间）一致，可信度较高 |

---

## 10. 需要用户拍板的开放决策（3 个）

1. **原文展开入口的形态**
   - A（推荐）：会话头部 `utilities` 里的常驻小信箱图标 + 未读计数，点击就地展开面板。
   - B：侧栏面板（`rightbar`），不占头部空间。
   - C：两者都要。
   - 推荐 A：离信封最近、不打断聊天、实现最轻。

2. **是否改宿主 `source.kind`**
   - A（推荐）：改（`{ kind:'supervisor-callback' }`），客户端同时用「kind + 文本前缀」双判据兜底 —— 对新消息最稳，对历史消息也能隐藏。
   - B：不改宿主，客户端只靠 `<supervisor-callback>` 文本前缀匹配 —— 零宿主风险，但依赖文本格式，格式一变就漏。
   - 推荐 A：判据更硬，且已核验 `source.kind` 自定义安全。

3. **进度汇报（`outcome=running`）是否也弹信封**
   - A（推荐）：只对终态（`done` / `failed` / `aborted` / `blocked` / `need-approval`）弹信封；`running` / `resumed` 只更新信箱计数与面板，不弹。
   - B：所有 outcome 都弹。
   - 推荐 A：子代理中途汇报频繁，全弹会刷屏，违背「不打断聊天」。
