# dsh-supervisor-envelope

把主管子代理回执的原始文本从 Web 聊天流里隐藏，原位渲染一条「细分割线 + 中间“回执”」；回执入口位于会话标题栏 utilities（dsh-supervisor-ui 的“主管”按钮已移除），提示与展开浮层从入口下方弹出。

- 聊天流：注册 exclusive 的 `target: 'chat'` 定义隐藏原文；`buildViewNode` 产出自定义 kind `supervisor-receipt-divider` 的 visible 节点，由注册到 keyed 槽 `conversation.chat.node` 的 `ReceiptDivider` 渲染成细分割线（running 也出分割线，但不弹通知）。
- 判定：`source.kind === 'supervisor-callback'` **或** 文本以 `<supervisor-callback>` 开头。
- 入口：session 级 list 槽 `conversation.session.header.utilities`，`order:-10`；仅事件启发式识别为主管的会话显示（本会话出现过回执），普通会话隐藏，按 sessionId 隔离。
- 浮层：按入口坐标定位，`position: fixed` + `createPortal(document.body)`，容器 `pointer-events: none`；左右保留 16px，窄屏限制宽度并监听 resize/scroll 重新定位。
- 时序：180ms 入场 / 4000ms 停留 / 240ms 淡出。
- 状态：done / failed / blocked / need-approval / aborted 弹信封；running 静默登记为已见，不弹也不显示未读数。

改动后**需刷新 GUI 页面（F5）才生效**。

## 并发与查看

按会话隔离。最多同时显示三封，总队列六封；溢出淘汰最早项。1.5 秒内第五条终态到达时合并计数，连续到达则滚动合并。悬停或键盘聚焦暂停动画，移开后继续。摘要最多两行、160 字符后截断；点信封查看该组原文（含 details、建议动作），点徽章开关历史。徽标固定为「✉ 回执」，不显示未读条数。切换会话重置提示，挂载时已有历史不补弹。

## 未验证

- 实机 UI 行为未亲眼确认（开发会话无浏览器权限）：信封是否弹出、位置是否正确、聊天流分割线是否按预期渲染（keyed 槽 `conversation.chat.node` 的自定义 kind 分发已按宿主源码 ChatNodeSeat.tsx:151/167 核验，但未在浏览器中核对），均未在浏览器中核对。
