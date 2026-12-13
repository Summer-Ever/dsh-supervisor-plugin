# dsh-supervisor 集成说明

本文面向 DSH 插件/宿主维护者，说明 `@local/dsh-supervisor` 的集成边界、调用链与回滚方式。

## 1. 架构

```
主管会话 (supervisor)
   │  supervisor_enable / supervisor_dispatch(_batch)
   ▼
index.js (apply)
   ├─ systemPrompt section (order 3150) ── 主管协议 / 下属汇报契约
   ├─ tools.register(9 个工具)
   ├─ active Map<childId, { activation, controller, task, supervisorId, name, title, startedAt, seq }>
   ├─ ctx.on('agent/error' / 'agent/disposed' / 'agent/status') ── 运行时异常告警（不含工具错误）
   └─ ctx.effect(startWatchLoop(ctx))
            │
            ▼
   ctx.subagents.startActivation({ provider:'spawn', delivery:'caller' })
            │
            ├─ 立即返回 { childId, name, result: Promise<SubagentResult>, dispose }
            └─ result.then / catch
                    ├─ formatActivationResult()
                    ├─ updateSubordinate() / closeSubordinate()
                    ├─ appendReport()
                    └─ deliverToAgent(supervisorId, '<supervisor-callback>…')
```

- `delivery:'caller'` 表示结果回到调用方，不发送标准 parent 通知；插件自己负责把结果送回主管会话。
- 派发表只存在于当前宿主进程内；宿主重启后内存中的 `activation` 句柄丢失，但 `subordinates/*.json` 仍可查询。
- watchdog 与派发回调解耦：watchdog 只负责「超时未汇报」提醒，不负责取回结果。

## 2. 宿主服务依赖

插件 `inject = ['tools', 'agents', 'subagents']`，实际使用：

- `ctx.inject(['systemPrompt'], …)`：注册 systemPrompt 段。
- `ctx.inject(['tools'], …)`：注册工具。
- `ctx.subagents.startActivation(spec)`：派发。
- `ctx.agents.get(sessionId)`：查询运行状态/投递回调（兼容 `Agent` 与 `{ agent }`）。
- `ctx.on(event, handler)`：订阅 `agent/error`、`agent/disposed`、`agent/status`（插件根 ctx 未加 scope 标签，按 DSH scope 规则可收到全局事件）；**不订阅 `session/event` 的 `tool/result`**。
- `ctx.effect(fn, label)`：注册常驻观察循环并随插件卸载清理。
- `ctx.logger?.warn?.()`：watchdog tick 异常日志（可选）。

不依赖任何 `@deepseek-ai/*` npm 包。

## 3. 工具协议

所有工具 `parameters` 使用按工具生成的 JSON Schema（`TOOL_SCHEMAS`），`output.render` 统一返回 JSON 文本块。字段校验在 `execute` 内完成：

- `supervisor_dispatch.task` 必填，trim 后非空，最长 12000。
- `supervisor_dispatch_batch.tasks` 必填数组，最多 20 项；每项是与单派发相同参数对象。
- `supervisor_report.outcome` 必须是 `running/resumed/stalled/done/blocked/need-approval`。
- `supervisor_check_report.outcome` 必须是 `running/resumed/stalled/done`。
- `supervisor_set_rules.rules` 最多 50 条、每条截断 2000 字。

## 4. 回调与状态字段

下属记录 `subordinates/<childId>.json` 的关键字段：

| 字段 | 说明 |
| --- | --- |
| `task` / `provider` / `model` | 派发参数快照 |
| `status` | `starting` → `running/resumed/stalled/blocked/need-approval` → `done/failed/aborted/canceled/evicted` |
| `stopReason` | 原生 stopReason（`completed/aborted/error/max-tokens/refusal`）、`reported`、`evicted` 或 `eviction-failed` |
| `resultSummary` | 结果摘要（最多 6000 字） |
| `completedAt` / `callbackAt` / `callbackPending` | 完成时间、回调投递时间、待补投标记 |
| `closedAt` / `closeReason` | 登记关闭时间与原因 |

回调投递遵循：`agent.status === 'running'` 用 `steer`，否则 `followup`，最后尝试 `inject`；任何异常返回 false，并把 `callbackPending` 留为 true 供后续排查/重试。`pendingFor()` 会把 `!closedAt || callbackPending === true` 的任务都算作待处理，因此即使记录已关闭但回调未送达，watchdog 仍会开检查单追查。

**去重规则**：只有终态汇报（`done`）会占用 `notified` 名额并抑制 `activation.result` 的第二次回调；`running/resumed/stalled/blocked/need-approval` 只是进度播报，不抑制结算回调。否则子代理汇报一次 `running` 后真正完成时主管将永远收不到完成通知、登记也永不关闭（这是 0.1.1 修复的真实缺陷）。

### 4.1 运行时异常告警

`apply()` 注册 3 个只针对 `active` 子代理的监听器，统一通过 `deliverToAgent` 投递 `<supervisor-alert>`：

| 事件 | 触发条件 | 处理 |
| --- | --- | --- |
| `agent/error` | 子代理运行中报错 | 立即告警；`runtimeKind='agent-error'`；检查单 `source:'runtime'`。 |
| `agent/status` | `status === 'idle'` 且仍在 active | 延迟 `SUPERVISOR_RUNTIME_ALERT_DELAY_MS` 复核，仍 active 且未为 `running` 才告警；`runtimeKind='idle-unreported'`。 |
| `agent/disposed` | 子代理已 dispose 但 result 未结算 | 延迟复核，仍 active 才告警；`runtimeKind='disposed'`。正常完成时 `activation.result` 先清理 active，不会误报。 |

告警同时 `updateSubordinate(childId, { runtimeIssue, runtimeIssueAt, runtimeKind })`，`supervisor_status` 会回显这三个字段、`runtimeInbox`（`agent.inbox.nextTurn/nextStep` 条数，用来区分「还在推进」与「卡住」）以及 `checks`（未关闭检查单，含 `check_id/subordinate/title/attempts`），即使 `supervisor-alert` 被错过也能从状态里找回。同一 child 同类异常按 `childId:kind:signature` 去重，并按 `SUPERVISOR_RUNTIME_ALERT_COOLDOWN_MS` 冷却；`finalizeChild`、`supervisor_cancel`、`supervisor_report(done)` 都会清理延迟 timer 与去重状态。

**工具调用错误边界（2026-12-12 产品需求）**：插件不监听 `session/event` 的 `tool/result`，因此 SearchError、FsError、MCP 工具失败、`ask_user_question` 被拒等工具级错误不会产生 `supervisor-alert`、检查单或完成回调。此类错误由子代理自行处理，或在其 `supervisor_report` 的 summary/details 中体现；子代理级 `agent/error`、aborted、blocked、未汇报超时等仍按上表/回调逻辑处理。

### 4.2 容量回收（evictIdleOnCapacity）

宿主 `maxActiveSubagents` 是每棵子代理树的并发上限；`startActivation` 在槽位不足时抛 `SubagentError`（`code: 'ACTIVATION_LIMIT_REACHED'`，message 含 `subagent limit reached`）。`dispatchOne()` 统一通过 `startActivationWithEviction(spec, supervisorId)` 调用宿主：

```
try startActivation
  ├─ 成功 → 返回 activation
  └─ ACTIVATION_LIMIT_REACHED 且 evictIdleOnCapacity !== false
        → evictOldestIdleChild(supervisorId)
             ├─ 候选筛选：entry.supervisorId === supervisorId（只动本插件本主管的 active 表）
             │             && !resultSettled && !signal.aborted
             │             && runtimeStatus === 'idle' && inbox 为空
             │             && 登记未关闭且状态非 blocked/need-approval
             │             && listDescendants(childId) 为空（有活后代不回收）
             ├─ 按 startedAt / seq FIFO 取最早
             ├─ await 后代查询后同步复检同一组条件（TOCTOU：期间可能转 running / 来消息 / 结算）→ 失败则跳过
             ├─ active.delete(childId) + clearRuntimeState()
             │     （先移出在途表：dispose 触发的 result 结算不再产生回调；复检通过到 delete 之间无 await）
             ├─ abort → await activation.dispose()
             │     ├─ 成功 → status/stopReason/closeReason = 'evicted'，appendReport('eviction')，发 <supervisor-eviction> 通知
             │     └─ 失败 → status='failed'、stopReason='eviction-failed'，发一条失败回调并占用终态名额（notified），继续下一个候选
             └─ 返回被回收 childId 或 null
        → null ? 抛原始容量错误 : 重试 startActivation（最多 MAX_EVICT_ATTEMPTS=20 次）
```

关键约束：

- **绝不触碰其他主管/普通会话的代理**：候选只来自本插件实例的 `active` Map，且 `supervisorId` 必须等于当前派发主管。
- **绝不 dispose running/忙碌代理**：`runtimeStatus !== 'idle'`、inbox 非空、结果已结算、已 abort、登记已关闭或状态为 `blocked`/`need-approval` 一律跳过；无候选时原错误上抛。
- **绝不误杀子树**：`ctx.subagents.listDescendants(childId, signal?)` 非空即跳过；查询失败保守跳过。宿主无该 API 时按无后代处理（兼容旧版/测试替身）。
- **await 后同步复检（TOCTOU）**：`await hasLiveDescendants()` 会让出事件循环，子代理可能在期间重新 running、收到 inbox 消息、结算结果并已投递完成回调、被汇报为 blocked/need-approval。复检在 await 后、`active.delete` 前执行；复检通过到删除之间无任何 await。复检失败只跳过该候选，日志记录原因。
- **结算优先于回收**：若结果在 await 期间结算，`finalizeChild` 已发 `done` 回调并关闭登记；复检因 `resultSettled`/active 无条目/已 `notified` 而跳过，绝不用“已回收”覆盖真实完成。
- **不产生重复完成回调**：回收前先 `active.delete`；`finalizeChild` 发现 active 无条目直接返回。已 `evicted` 记录的迟到 `supervisor_report` 返回 `{evicted:true, ignored:true}`，`supervisor_cancel` 返回 `{status:'evicted', alreadyEvicted:true}`。`supervisor_report` 先判重（`notified`/已关闭终态记录）再 `markReported`，`done` 之后迟到的 `running` 返回 `{duplicate:true}`。
- **dispose 失败不悬空**：`failEviction()` 把登记收口为 `failed/eviction-failed`、`callbackPending` 按投递结果落库，并发一条失败回调且 `notified.add`（占用该 child 的终态名额）；迟到 `done` 返回 `{evictionFailed:true, ignored:true}`，不会产生第二条回调；`supervisor_cancel` 返回 `{status:'failed', evictionFailed:true, alreadyEvicted:true}`。
- **重试有界**：`MAX_EVICT_ATTEMPTS = 20`，防止宿主持续报容量错误时无界循环。
- **状态可见性**：`evicted` 是终态关闭记录，默认 `supervisor_status` 列表（未关闭任务）不展示，避免历史回收行长期污染视图；通过 `<supervisor-eviction>` 通知、`supervisor_status({ child_id })` 的 `evicted/evictionNoticeAt/closed` 或 `include_closed: true` 查看。通知投递失败时 `callbackPending:true` 并进入 `pendingFor()`，由 watchdog 追查；投递成功则 `callbackPending:false`。

配置与回滚见 `README.md`「容量回收」章节：`evictIdleOnCapacity: false` 即退回容量错误直接上抛的旧行为。

## 5. Jin-Ultra 隔离

Jin 侧补丁仅两处：

1. `orchestrator.js` 中新增 `isSupervisorSessionId(dshHome, sessionId)`：读 `dshHome/supervisor/registry.json`，判断 `sessions[sessionId].supervisor === true`，异常一律 false。
2. `OrchestratorStore.getSessionState(sessionId)` 开头：命中 supervisor 时返回 `cloneSession({ ...this.#defaultSessionFromGlobal(), enabled:false, phase:'plan' })`。

因此 supervisor 会话及其子代理不会进入 Jin 状态机；其他会话完全不受影响。不修改 `isActiveForSession` 与 `subagent-router.js`。

## 6. 安装检查清单

1. `node --check dsh-supervisor/index.js` 等全部 JS/MJS 通过。
2. `node --test dsh-supervisor/test/supervisor.test.mjs dsh-supervisor/test/runtime-events.test.mjs` 全绿。
3. 临时 `SUPERVISOR_HOME` 下 `node dsh-supervisor/src/watch-loop.mjs --once` 输出 `idle: no pending dispatches`。
4. plugin_manager `install_bundle` 安装本目录；`list_plugins` 确认 `dsh-supervisor` enabled。
5. 重启 GUI/宿主后，新建会话调用 `supervisor_enable` 验证工具出现。

### 6.1 真实宿主验收记录（2026-12-12）

| 场景 | 触发 | 结果 |
| --- | --- | --- |
| 工具异常（新边界） | 子代理调用工具报错（`ask_user_question` 被拒、搜索/文件工具失败等） | 2026-12-12 起不再产生 `<supervisor-alert>`/检查单/回调；由 fake-ctx 单测 `session/event tool/result error：不产生 supervisor-alert、检查单或回调` 覆盖；子代理正常结束仍收到 done 回调 |
| 正常完成 | 子代理不汇报、直接回复 | 收到 `状态：done / completed` |
| 主动取消 | 对运行中的子代理调 `interrupt_agent` | 只收到 `状态：aborted / aborted`，不再额外报 `AbortError`（修复后实测） |
| 非终态汇报 | 子代理 `supervisor_report(running)` 后结束 | 先 running、后 done 两条回调；登记 `closedAt>0`、`pending` 归零（修复后实测） |
| watchdog | 写入 31 分钟未汇报的派发记录，等宿主 15s tick | 收到 `<supervisor-check>`，`supervisor_check_report(done)` 可关闭 |

`agent/error`、`agent/disposed`、`agent/status idle` 三条依赖宿主内部故障注入，当前由 fake-ctx 单测覆盖；升级 DSH 后应优先重跑 `test/runtime-events.test.mjs` 的对应用例。

## 7. 常见问题

- **插件未加载**：检查 package.json 的 `dsh.bundle.patch` 是否指向 `cordis.patch.yml`，以及 profile 是否重启。
- **派发报 `UNSUPPORTED_CAPABILITY`**：部分 provider 不支持 `name`；省略 `name` 或确认 `provider:'spawn'`。
- **收不到回调**：确认主管会话仍在运行且 `deliverToAgent` 返回 true；查看 `callbackPending` 与 `reports.jsonl`。
- **watchdog 不提醒**：检查 `SUPERVISOR_WATCH_TICK_MS` 与 `SUPERVISOR_DELEGATION_TIMEOUT_MS`，确认 supervisor 会话仍登记在 `registry.json`。

## 8. 回滚

- 插件侧：plugin_manager 禁用/卸载 `@local/dsh-supervisor`。
- Jin 侧：删除 `isSupervisorSessionId` 函数与 `getSessionState()` 开头 guard 行。
- 状态侧：删除 `SUPERVISOR_HOME` 目录（默认 `$DSH_HOME/supervisor`）。
