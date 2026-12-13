# @local/dsh-supervisor

DSH **主机插件**（host-only）：把一个普通会话激活为「主管」，让它可以派发执行子代理，并在子代理完成 / 异常 / 取消时自动收到回调；同时提供常驻 watchdog 检查与规则管理。

本插件不注册任何客户端 UI、不包含浏览器端 bundle、不依赖第三方 npm 包。

## 能力概览

- **主管协议注入**：仅对 `supervisor: true` 且未禁用的会话注入主管指令（systemPrompt order 3150）。
- **原生派发**：调用 DSH 原生 `ctx.subagents.startActivation({ provider: 'spawn', delivery: 'caller' })`，立即返回，不阻塞主管。
- **自动回调**：子代理结果 Promise 完成/异常时写入回调文本到主管会话；主管在运行中则 `steer`，空闲则 `followup`。
- **容量回收（evictIdleOnCapacity）**：宿主 `maxActiveSubagents` 达到上限、`startActivation` 抛 `ACTIVATION_LIMIT_REACHED` 时，按 FIFO 回收本主管最早创建的空闲子代理后自动重试派发；默认开启，可配置关闭。详见下文「容量回收」。
- **状态读缓存**：`registry/settings/sessions/subordinates` 的 JSON 读取带 500ms（可配置）进程内缓存，写操作同步刷新，减少 systemPrompt 注入与 `supervisor_status` 的重复磁盘 I/O；跨进程写入最长一个 TTL 后可见。
- **记录清理（supervisor_cleanup）**：按保留期删除本主管的已关闭派发记录，并清理过期的已解决检查单与检查日志；支持 `dry_run` 预览，不触碰其他主管的数据。
- **运行时异常告警**：监听 `agent/error`、`agent/disposed`、`agent/status`（idle 未结算）等**子代理级**异常，向主管投递 `<supervisor-alert>` 并生成可处理的检查单；同 child 同类异常带签名去重与冷却，正常完成不重复告警。**工具调用错误（`session/event` 的 `tool/result`，如 SearchError、FsError、MCP 工具失败）不告警、不生成检查单、不回调**——它们属于子代理内部执行细节，由子代理自行处理或在其汇报中体现。
- **不丢回调**：非终态汇报（`running/resumed/stalled/blocked/need-approval`）只做进度播报，不占用「已回调」名额；真正的 `activation.result` 仍会再发一次完成/失败回调。只有 `done` 才抑制第二次回调。回调投递失败时记录 `callbackPending: true`，该任务继续留在待处理列表，由 watchdog 追查。
- **下属汇报契约**：被派发会话的 systemPrompt 会附任务与 `supervisor_report` 汇报契约。
- **watchdog**：宿主内常驻观察循环（默认 15 秒一次，unref），对超时未汇报的派发生成检查单并提醒主管。
- **规则管理**：支持全局/本会话规则与自定义 directive（最多 50 条，每条 2000 字）。
- **Jin 隔离**：Supervisor 会话及其子代理不进入 Jin-Ultra 状态机（由 Jin 侧最小 guard 实现）。

## 安装

### 方式一：plugin_manager（推荐）

在 DSH 的 plugin_manager 中安装本目录作为 bundle：

- 本地开发目录：`link:<DSH_WORKSPACE>\dsh-supervisor`
- 或安装绝对目录：`<DSH_WORKSPACE>\dsh-supervisor`

安装后确认 `list_plugins` 中出现 `dsh-supervisor` 且为 enabled。必要时重启 GUI / 宿主进程使插件生效。

### 方式二：手动挂载（仅调试）

不要在 profile `package.json` 中手工添加依赖；应使用 plugin_manager 的 bundle 安装。若必须临时调试，可在插件配置中直接加载本目录的 `index.js`，但不建议用于长期环境。

## 工具表

| 工具 | 作用 |
| --- | --- |
| `supervisor_enable({ label?, enabled? })` | 将当前会话激活为主管；注入主管协议并开启派发能力。 |
| `supervisor_dispatch({ task, label?, name?, provider?, model?, reasoning_effort?, agent_preset?, max_depth?, cwd? })` | 派发一个执行子代理，立即返回 `{ child_id, name, status: 'dispatched' }`。`cwd` 必须是已存在的绝对目录，否则在登记/激活前报错。 |
| `supervisor_dispatch_batch({ tasks })` | 批量派发（最多 20 项），单项失败不阻断，返回 `{ dispatched, failed }`。 |
| `supervisor_status({ child_id?, include_closed?, limit? })` | 查看单个任务或本主管的任务列表、待汇报数与未关闭检查单（`checks`）；任务含 `runtime`、`runtimeInbox`、`closed`、`evicted`、`evictionFailed`、`evictionNoticeAt`、`missing`、`callbackPending` 与（若有）`runtimeIssue/runtimeIssueAt/runtimeKind`。 |
| `supervisor_report({ outcome, summary, details? })` | 下属向主管汇报；`outcome` 取 `running/resumed/stalled/done/blocked/need-approval`，`done` 时关闭登记。终态（已通知/已关闭）的记录不再接受汇报，返回 `{duplicate:true}` 或 `{ignored:true}`；已回收记录返回 `{evicted:true}` / `{evictionFailed:true}`。 |
| `supervisor_check_report({ check_id, outcome, note? })` | 主管回报 watchdog 检查单。 |
| `supervisor_set_rules({ scope, rules?, directive? })` | 设置全局或本会话规则。 |
| `supervisor_cancel({ child_id })` | 取消在途派发并关闭登记；已回收（`evicted`）的记录返回 `alreadyEvicted: true`。 |
| `supervisor_cleanup({ older_than_days?, dry_run? })` | 清理本主管超过保留期（默认 7 天，按 `closedAt`）的已关闭派发记录，并删除过期的已解决检查单/检查日志；`dry_run: true` 只预览。 |
| `supervisor_archive({ dry_run?, name_pattern?, limit?, only_inactive? })` | 批量归档子代理会话（只写归档标记，不删除；面板行不会减少）。 |
| `supervisor_unarchive({ backup_path?, session_ids?, dry_run? })` | 按备份文件或 id 列表取消归档。 |
| `supervisor_purge({ ids, keep?, applyNow? })` | **排队 + detached helper**：DSH 正常退出后自动删除命中的 `subagent/catalog` 事件、移走会话目录与 projcache，下次启动面板即干净。DSH 运行中绝不写日志。详见 [docs/PURGE-QUEUE.md](docs/PURGE-QUEUE.md)。 |

## 状态目录

状态根目录由 `SUPERVISOR_HOME` 指定；未设置时为 `$DSH_HOME/supervisor`（通常 `%USERPROFILE%\.dsh\supervisor`）。

```
supervisor/
├── registry.json        # 会话注册表（supervisor/enabled/label 等）
├── settings.json        # 全局规则与 directive
├── sessions/<id>.json   # 每会话规则、检查单、检查日志
├── subordinates/<id>.json # 下属派发记录（task/status/stopReason/resultSummary/callback*）
└── reports.jsonl        # 汇报追加日志
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SUPERVISOR_HOME` | `$DSH_HOME/supervisor` | 状态根目录；测试时建议指向临时目录。 |
| `SUPERVISOR_WATCH_TICK_MS` | `15000` | 宿主内 watchdog 扫描间隔（毫秒）。 |
| `SUPERVISOR_DELEGATION_TIMEOUT_MS` | `1800000`（30 分钟） | 派发多久未汇报即生成检查单。 |
| `SUPERVISOR_REPORT_TIMEOUT_MS` | `1800000`（30 分钟） | 下属汇报超时阈值（与派发超时一致）。 |
| `SUPERVISOR_FORCE_COOLDOWN_MS` | `600000`（10 分钟） | 同一派发两次强制提醒的最小间隔。 |
| `SUPERVISOR_RUNTIME_ALERT_DELAY_MS` | `3000` | `agent/status idle` / `agent/disposed` 的延迟复核窗口（上限 60000）。 |
| `SUPERVISOR_RUNTIME_ALERT_COOLDOWN_MS` | `60000` | 同一 child 同类运行时异常告警的冷却（上限 3600000，0 表示不冷却）。 |
| `SUPERVISOR_CACHE_TTL_MS` | `500` | 状态 JSON 进程内读缓存 TTL（0–60000ms）；写操作始终同步刷新本进程缓存。 |

## 使用流程

1. 在主管会话调用 `supervisor_enable({ label: '开发主管' })`。
2. 用 `supervisor_dispatch` 派发任务；记录返回的 `child_id`。
3. 子代理在自己的会话中按契约调用 `supervisor_report`；主管收到 `<supervisor-callback>` 消息。
4. 主管用 `supervisor_status` 查看任务；watchdog 对超时任务下发 `<supervisor-check>`，用 `supervisor_check_report` 处理。
5. 子代理完成（`done`）后派发登记自动关闭；也可用 `supervisor_cancel` 主动取消。
6. 定期用 `supervisor_cleanup({ dry_run: true })` 预览，再实际删除超过保留期的已关闭记录。

`supervisor_dispatch_batch` 的 `tasks` 每项是与单派发相同的对象；最多 20 项。

## 容量回收

宿主对每棵子代理树有并发上限（`maxActiveSubagents`，默认 8）。达到上限后 `ctx.subagents.startActivation` 会抛 `ACTIVATION_LIMIT_REACHED`；本插件可在抛错时回收一个空闲子代理再重试，避免主管因上限而无法继续派发。

### 配置

`cordis.patch.yml`：

```yaml
- insert:
    - id: dsh-supervisor
      name: '@local/dsh-supervisor'
      config:
        watch: true
        defaultMaxDepth: 4
        # true（默认）：容量错误时回收最早空闲子代理后重试
        # false：关闭回收，容量错误原样上抛
        evictIdleOnCapacity: true
```

### 行为

1. 仅当 `startActivation` 抛出 `code === 'ACTIVATION_LIMIT_REACHED'`（或 message 含同标识）且 `evictIdleOnCapacity !== false` 时触发。
2. 候选必须同时满足：**本插件 `active` 表中、由同一主管派发**；`runtimeStatus === 'idle'`；`inbox.nextTurn/nextStep` 均为空；`activation.result` 尚未结算且未投递过终态通知；未被 abort；**没有活着的后代（孙代理）**；登记未关闭；状态不是 `blocked` / `need-approval`（等待授权/审批的子代理不回收）。绝不扫描或处置其他主管/普通会话的子代理。
3. 按 `startedAt` 升序回收最早创建者，同一毫秒内按自增 `seq` 保证 FIFO。
4. 回收：abort → `await activation.dispose()` → 记录 `status: 'evicted'`、`stopReason: 'evicted'`、`closeReason: 'evicted'`、`evictionNoticeAt`，`callbackPending` 按通知投递结果落库，追加 `kind: 'eviction'` 报告。**不发完成回调，改发一条独立的 `<supervisor-eviction>` 通知**（含 childId、名称、任务、原因），主管不会“无感”。该 child 迟到的 `activation.result`、`supervisor_report`、`supervisor_cancel` 都会被识别为已回收并静默忽略（`supervisor_cancel` 返回 `alreadyEvicted: true`）。
5. 回收成功后重试 `startActivation`；单次派发最多尝试 `MAX_EVICT_ATTEMPTS = 20` 次，防止宿主持续报容量错误时死循环。
6. 没有可回收对象（全是 running / inbox 非空 / 有后代 / 等待授权 / 非本主管）时，**抛出原始容量错误**，不 dispose 任何 running 子代理。

### 边界

- **两次复核（TOCTOU）**：`await hasLiveDescendants()` 会让出事件循环，期间子代理可能重新 running、收到新 inbox 消息、结果结算并已投递完成回调、被汇报为 blocked/need-approval。因此 await 之后、`active.delete` 之前会用同一套条件**同步复检**，复检失败就跳过该候选继续下一个；从复检通过到 `active.delete` 之间没有任何 await，避免“检查后状态又变”的误杀。
- **结算优先**：若结果在 await 期间结算，`finalizeChild` 已发出 `done` 回调并关闭登记；复检因 `resultSettled` / active 条目消失 / 已通知而跳过，绝不会用“已回收”覆盖真实完成。
- **dispose 失败**：不会静默吞掉。记录标记 `status:'failed'`、`stopReason:'eviction-failed'`、`closeReason:'eviction-failed'` 并向主管发一条失败回调，该回调**占用该 child 的终态名额**（`notified`），迟到的 done 汇报返回 `{evictionFailed:true, ignored:true}`，不会产生第二条回调；`supervisor_cancel` 返回 `{status:'failed', evictionFailed:true, alreadyEvicted:true}`。随后继续尝试下一个候选，绝不把已 abort 的 child 留成无人跟踪的孤儿登记。
- **有后代不回收**：`dispose` 会连坐整棵子树，若 `ctx.subagents.listDescendants(childId)` 返回非空则跳过该候选（查询失败时保守跳过；宿主未提供该 API 时按无后代处理）。
- **可见性**：`evicted` 是终态关闭记录，默认 `supervisor_status` 列表（未关闭任务）不展示，避免历史回收行长期污染视图；通过 `<supervisor-eviction>` 通知、`supervisor_status({ child_id })` 或 `include_closed: true` 查看，记录带 `evicted: true`、`closed: true`、`evictionNoticeAt`。通知投递失败时 `callbackPending: true`，会留在待处理列表由 watchdog 追查，不会静默丢失。
- **终态不被迟到进度覆盖**：`supervisor_report` 先判重（`notified` / 已关闭终态记录）再 `markReported`，`done` 之后迟到的 `running` 返回 `{duplicate:true}`，不覆盖终态、不重复回调。
- **与 `supervisor_cancel` 的区别**：`cancel` 是主管主动取消（记录 `canceled`），容量回收是插件为腾槽位自动执行（记录 `evicted`）。

### 回滚

在 `cordis.patch.yml` 中把 `evictIdleOnCapacity` 改为 `false`（或删除该行，仍默认开启 → 必须显式写 `false`），重新加载插件即可。回滚后行为退回 0.1.1：容量错误直接上抛，不回收任何子代理。

## 状态清理

`supervisor_cleanup` 用于控制 `subordinates/` 与 `sessions/*.json` 的增长：

- 仅处理 `supervisor` 字段等于当前主管的派发记录，**不会删除其他主管或普通会话的记录**。
- 只删除已关闭（有 `closedAt`）且 `closedAt < now - older_than_days` 的记录；open/running 记录一律保留，返回值里的 `open_records` 给出数量。
- 同时删除本会话 `sessions/<id>.json` 中 `resolvedAt` 超过保留期的检查单，以及 `checkLog` 中 `at` 超过保留期的条目；未解决的检查单保留。
- `dry_run: true` 只返回 `removable/prunable_checks/prunable_check_logs` 等预览值，不删除任何文件。
- 默认保留 7 天；`older_than_days` 取值 0–3650。删除是物理删除，不可恢复，建议先 dry-run。

## Jin-Ultra 隔离

Jin 侧在 `orchestrator.js` 中增加了 `isSupervisorSessionId(dshHome, sessionId)`，`getSessionState()` 对此类会话返回 `enabled:false` 的 plan 状态。因此：

- supervisor 主管会话不会启用 Jin 协议、plan 门控与 handoff/handback 工具；
- supervisor 子代理同样不进入 Jin 状态机；
- 普通会话的 Jin 行为不变。

## 回滚

1. 在 plugin_manager 中禁用或卸载 `@local/dsh-supervisor` bundle。
2. 若只回滚 Jin guard：删除 `orchestrator.js` 中 `isSupervisorSessionId` 函数与 `getSessionState()` 开头的一行 guard 即可，其他代码不变。
3. 如需清空状态：停止插件后删除 `SUPERVISOR_HOME`（默认 `$DSH_HOME/supervisor`）目录；该目录只含本插件生成文件。

## 测试

```powershell
node --check dsh-supervisor/index.js
node --test dsh-supervisor/test/supervisor.test.mjs dsh-supervisor/test/runtime-events.test.mjs
node --test dsh-supervisor/test/purge-queue.test.mjs   # 清理队列/协议注入单测（8 条）
node dsh-supervisor/test/purge-e2e.mjs                 # 真实日志副本的 detached 端到端（约 40s）
$env:SUPERVISOR_HOME = Join-Path $env:TEMP 'dsh-supervisor-watch-test'
node dsh-supervisor/src/watch-loop.mjs --once
```

当前覆盖 81 条自动化用例（74 通过；`envelope.test.mjs` 1 条、`list-routing.test.mjs` 4 条为既有环境依赖失败，与本次改动无关），覆盖：派发/批量派发（含 `cwd` 绝对路径校验）、完成/异常/取消回调、非终态汇报不吞结算回调、终态汇报去重与迟到进度不覆盖终态、回调投递失败保留 `callbackPending`、`agent/error`、`agent/disposed`、`agent/status idle`、工具错误不告警（`tool/result` 被忽略）、取消（AbortError）不重复告警、watchdog 到期开单/重发/已解决、规则注入（含本会话 directive 覆盖）、`deliverToAgent` 分支、容量回收（FIFO/无候选/开关/同主管隔离/evicted 记录/dispose 失败/活后代跳过/await 期间转 running 或 inbox 到信/结算抢先/blocked 与 need-approval 保护/回收通知可观测性/通知投递失败兜底）、`supervisor_cleanup` 与状态读缓存、`supervisor_purge` 清理队列与 `subagent/catalog` 重写、汇报协议注入。

真实宿主验收（已实测）：

| 场景 | 触发方式 | 观察点 |
| --- | --- | --- |
| 工具异常（2026-12-12 需求变更后） | 子代理调用工具报错（`ask_user_question` 被拒、搜索/文件工具失败等） | **不再**产生 `<supervisor-alert>`/检查单/回调；子代理正常结束后仍收到 `状态：done` 完成回调（fake-ctx 单测覆盖） |
| 正常完成 | 子代理不调用任何汇报工具 | 主管收到 `状态：done / completed` 回调 |
| 非终态汇报 | 子代理先 `supervisor_report(running)` 再结束 | 先收到 running 进度回调，随后仍收到 done 完成回调，登记关闭、`pending` 归零 |
| watchdog | 人为写入 31 分钟未汇报的派发记录 | 主管收到 `<supervisor-check>`，`supervisor_check_report` 可关闭 |

未在真实宿主中稳定复现、但已有 fake-ctx 单测覆盖的事件：`agent/error`（模型/驱动级异常）、`agent/disposed`（宿主主动销毁）、`agent/status idle`（子代理空闲但未结算）。这三类依赖宿主内部故障注入，建议在升级 DSH 后优先重跑对应单测；真实环境一旦发生，告警路径为 `<supervisor-alert>` + 检查单。

## 已知限制

- `supervisor_dispatch` 的 `name` 使用原生 spawn 命名；若宿主返回 `UNSUPPORTED_CAPABILITY`，可省略 `name` 让宿主自动生成。
- 工具 schema 使用宽泛的 `additionalProperties: true`，字段级校验在 execute 内完成。
- 客户端 UI 不包含在本插件内；所有交互通过工具与 systemPrompt 完成。
