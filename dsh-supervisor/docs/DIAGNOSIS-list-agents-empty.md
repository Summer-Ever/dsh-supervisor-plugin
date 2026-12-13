# 诊断：主管/子代理 list_agents、jin_list_agents 返回空 & steering 可达性

日期：2026-12-12（Asia/Shanghai）。诊断会话：900adf33-5c1c-400d-a65f-2602a6ef8a5c（主管 session-3f9bfb92-939d-4233-a8c5-294cca917633 派发）。
结论：**根因不在 dsh-supervisor/，在 Jin-Ultra 插件的 agent-bridge 与宿主 SubagentService 的方法面缺口**。本插件派发注册、消息投递均健康，无需改动；Jin-Ultra 与宿主按任务约束禁改，故只落证据与回归测试。

## 根因链（全部有源码行号）

1. Jin-Ultra 对**所有** agent 安装桥接（含主管及其派发子代理；Jin 的 supervisor 隔离只作用于 orchestrator 状态机，不在桥接层）：
   `<DSH_HOME>\plugins\Jin-Ultra\lib\agent-bridge.js:302` `ctx.on('agent/created', …)`。
2. 桥接把原生 `list_agents` 无条件改写为 `jin_list_agents`：
   同文件 `:6-10` ALIASES（list_agents→jin_list_agents）；`:148-184` registerDispatch 在 `tools/execute` 改写 `exec.name`；`:166` `nativeRosterCall = original !== 'list_agents' && …` —— **list_agents 被显式排除出"保留原生"分支**，只要 alias 与原生定义同时存在即 route=true。
3. `jin_list_agents` 默认 scope=children 调用宿主**不存在**的方法：
   同文件 `:118` `const children = await (descendants ? sub?.listDescendants?.(exec.agent.id, exec.signal) : sub?.listChildren?.(exec.agent.id, exec.signal)) ?? [];`
   宿主 SubagentService（`<DSH_INSTALL>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-subagent\src\index.ts`）**没有 listChildren**，只有 `listDescendants`（:427）。方法全表（行号）：resolveMaxDepth:239、startActivation:252/259/267、rootOf:300、namesOf:312、resolveName:331、waitForTreeWork:351、sendMessage:368、interrupt:392、drainDescendants:404、listDescendants:427、prompt:451、interruptByUser:504、registerProvider:522、getProvider:548。
   → `sub?.listChildren?.()` 为 undefined，`?? []` 兜底 → **children 视图恒空**。
4. 即使 scope='descendants'，也是从 `exec.agent.id`（调用者自身）起列，而非宿主 list_agents 的 `rootOf(caller)` 全树视角：叶子子代理仍返回 []。宿主原生实现永远至少返回 root 行：
   `<DSH_INSTALL>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-tool-subagent-control\src\list-agents.ts:87-92`（首行 `{name:'lead',…}` + listDescendants(rootOf(caller).id)）。
   → **返回 [] 的 list_agents 必然不是宿主实现**，这是判定桥接劫持的判别式。
5. 主管会话的 Jin 团队 roster 为空（supervisor 隔离），teammate 行也为空 → 最终 []。

## 实证

- 主管会话日志 `<DSH_HOME>\sessions\--<工作区 slug>--\session-<id>\session.v4.jsonl.zstd`（多帧 zstd，按 magic 28 B5 2F FD 切帧解码）：
  - 14 条 `subagent/catalog` 事件，全部 mode:'continuable' 带 name → **dsh-supervisor 派发确实写入宿主 catalog，注册无问题**。
  - seq800 `list_agents {}` → seq801 结果 `[]`；seq807 `jin_list_agents {scope:'children'}` → seq808 `[]`。
- live 复现：本诊断会话（主管派发子代理）内 `list_agents({})` → `[]`、`jin_list_agents({})` → `[]`，与机制预测一致。
- 机制复现测试：`dsh-supervisor/test/list-routing.test.mjs`（对真实宿主源码做方法面契约断言 + 用宿主真实方法面 stub 复现 Jin :118 表达式恒空 + 复现 :166 路由判定）。

## steering 可靠性：可靠（3/3 送达）

子会话 abef97a4-b783-40dd-af80-84dbdc70fa1c 日志（同目录）中，主管 3 次 `jin_send_message`（seq734/753/786，均 sent:true via subagent）对应：
- seq118/215/263 `agent/inbox/spliced` target:'next-step'，插入 "Agent lead sent a message: …"；
- seq127/222/272 `user/message` source `{kind:'agent-message', form:'relay', senderSessionId:'session-3f9bfb92…'}`。
→ steering 消息**可靠进入子代理模型上下文**（next-step 注入）且落盘为会话事件。宿主路径：`dsh-subagent\src\manager.ts:567-583` sendMessage delivery:'steer'；`src\index.ts:368` sendMessage。
本会话的 supervisor-task 亦经 `agent/inbox/spliced` target:'next-turn'（seq4）→ user/message（seq9）进入上下文。
GUI 可见性（对话流渲染）属 ui/envelope 插件职责，本次未验证（见下）。

## dsh-supervisor 侧健康证据

- catalog 提交对 delivery:'caller' 无条件：`dsh-subagent\src\manager.ts:406-417`；rootOf：`:509-522`。
- 重复/匿名派发不串台：既有自动唯一命名修复与测试（test/core.test.mjs、test/pending-fix.test.mjs）覆盖。
- 取消：主管 seq812/813 supervisor_cancel abef97a4 → ok。注意：取消仅 dispose activation，catalog 条目仍在，宿主 send_message 可冷恢复已取消子代理——这是宿主续聊语义，不是 dsh-supervisor 缺陷。

## 修复归属（本任务不改）

最小修复应在 Jin-Ultra agent-bridge.js:118：children 视图改用 `sub.listDescendants(exec.agent.id)` 过滤 depth===1（或宿主新增 listChildren）；并重新评估 :166 对 list_agents 的无条件劫持。两者均在禁改清单内。

## 修复落地（2026-12-12 12:24，主管授权扩展写域后由 msg-visibility-fix 会话实施）

- 改动仅 `<DSH_HOME>\plugins\Jin-Ultra\lib\agent-bridge.js:118-120`（原 :118 一行替换为三行）：
  `const listed = await sub?.listDescendants?.(exec.agent.id, exec.signal) ?? [];`
  `const children = descendants ? listed : listed.filter((entry) => entry.parentId === exec.agent.id);`
  用 parentId 过滤而非 depth===1：宿主 listDescendants 的 depth 是相对调用者的递归深度，直接子代 depth=1，但 parentId 判定对诊断行同样成立且语义更直接（行形状见 `dsh-subagent\src\list-children.ts:17-24`）。descendants 分支、team roster 合并、:166 路由均未改。
- 测试重写：`dsh-supervisor/test/list-routing.test.mjs` 7 项全过（0 跳过，asar 契约断言真实执行）：宿主方法面缺口、root 行判别式、修复契约（含禁止 `sub?.listChildren` 调用）、**从真实桥接源码提取修复后表达式执行**（new Function，非手写副本）验证主管 children 可见（含诊断行、孙代不混入）、叶子为空、descendants 全量不回归、服务/方法缺失兜底 []、:166 teammate 路由不回归。
- 命令：`ELECTRON_RUN_AS_NODE=1 & $env:DSH_NODE_EXECUTABLE <test文件>`（直接执行，node:test 自带 runner）→ tests 7 / pass 7 / fail 0 / skipped 0；`--check agent-bridge.js` 无语法错误。
- 注意：`--test`  runner 模式在本环境出现输出捕获异常（空输出/空退出码），直接执行文件正常；未深究（宿主/工具链问题，超出写域）。
- 仍未验证：live GUI 可见性、取消后 send_message 冷恢复行为、补丁在真实主管会话的 live list_agents 返回（需插件重载，任务禁止安装重载；补丁生效需宿主重启或插件热重载）。

## 未验证项

- GUI 对话流中 steering 消息的可见渲染（ui/envelope 职责，禁改范围外）。
- scope:'descendants' 在主管会话的 live 返回（未调用，避免触碰真实树状态之外的额外调用；机制已由源码+stub 测试覆盖）。
- 已取消子代理被 send_message 冷恢复的实际行为（仅源码推断）。