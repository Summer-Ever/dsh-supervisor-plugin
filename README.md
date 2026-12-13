# 主管模式（Tenon Supervisor）· DeepSeek Harness 插件

> 面向 DeepSeek Harness（DSH）的主管-执行多代理编排插件：把普通会话变成「主管」，派发执行子代理、自动收到回调，并在回执面板与超时看板里看清每一个派发的状态。

**分发包版本：v0.1.3** · 适配 **DSH ≥ 0.2.1-rc.5**（在 0.2.2-rc.5 上打包验证） · **Windows**

本仓库即 v0.1.3 分发包的源码与发布页；每个版本同时提供可解压即用的 zip（见 [Releases](https://github.com/Summer-Ever/dsh-supervisor-plugin/releases)）。

---

## 1. 它解决什么问题

DSH 原生支持派发子代理，但「派了之后谁在跑、跑到哪、有没有回话、超时了怎么办」需要人盯着。主管模式把这件事做成协议：

- 主管会话调用一次 `supervisor_enable`，即获得派发能力与主管指令；
- 派发立即返回，不阻塞主管继续思考；
- 子代理完成后**自动回调**到主管会话，异常、取消、被回收也各有独立通知；
- 超过阈值未汇报，由常驻 watchdog 生成**检查单**并提醒，同一张单最多提醒 3 次后自动收敛；
- Web 端把回执从聊天流里摘出来，显示为自动淡出的**小信封**与**回执面板**，不打断正文阅读。

## 2. 三个插件

| 插件 | 包名 | 版本 | 作用 |
| --- | --- | --- | --- |
| `dsh-supervisor` | `@local/dsh-supervisor` | 0.1.1 | 主管协议、派发与自动回调、watchdog 观察循环、归档/清理（主机插件，无客户端代码） |
| `dsh-supervisor-ui` | `dsh-supervisor-ui` | 0.1.0 | 会话级主管回执面板（Web 客户端） |
| `dsh-supervisor-envelope` | `dsh-supervisor-envelope` | 0.1.0 | 回执小信封：把主管回执从聊天流里摘出，显示在会话区左上角并自动淡出（Web 客户端） |

> 分发版本号（0.1.3）与包内 `package.json` 版本号相互独立：分发版本记录「这一版打包包含了哪些修复」，插件版本按插件自身语义化版本推进。

## 3. 功能

### 3.1 主管模式

`supervisor_enable({ label?, enabled? })` 把当前会话激活为主管：注入主管协议（systemPrompt）、开启派发与汇报能力。协议只对 `supervisor: true` 且未禁用的会话注入。

### 3.2 派发

- `supervisor_dispatch`：调用 DSH 原生 `ctx.subagents.startActivation({ provider: 'spawn', delivery: 'caller' })`，立即返回 `{ child_id, name, status: 'dispatched' }`；`cwd` 必须是已存在的绝对目录，否则在登记前报错。
- `supervisor_dispatch_batch`：一次最多 20 项，单项失败不阻断。
- **容量回收**（`evictIdleOnCapacity`，默认开启）：宿主并发上限（`maxActiveSubagents`，默认 8）触顶、`startActivation` 抛 `ACTIVATION_LIMIT_REACHED` 时，按 FIFO 回收本主管最早创建的空闲子代理后重试；只回收同时满足「本主管派发 / idle / inbox 为空 / 未结算 / 无活后代 / 非 blocked、need-approval」的候选，绝不动其他主管或普通会话的子代理。回滚方式见 `dsh-supervisor/README.md`。

### 3.3 回调

- 子代理结果 Promise 完成/异常时写入回调文本：主管运行中则 `steer`，空闲则 `followup`。
- `running / resumed / stalled / blocked / need-approval` 这类非终态汇报只做进度播报，**不占用终态名额**，真正的完成回调仍会到达；只有 `done` 抑制第二次回调。
- 回调投递失败会记 `callbackPending: true`，任务留在待处理列表由 watchdog 追查，不会静默丢失。
- 运行时异常（`agent/error`、`agent/disposed`、`agent/status idle` 未结算）投递 `<supervisor-alert>` 并开检查单，同 child 同类异常带去重与冷却；**工具调用错误不告警**（属子代理内部执行细节）。

### 3.4 回执面板

Web 端把主管回执从正文流里摘出来，放进两个位置：

- **小信封**：会话区左上角，几秒后自动淡出；点击可展开。
- **回执面板**：按会话分组，每组显示最新 3 条（`GROUP_VISIBLE=3`），组间组内均按最新倒序并显示总数，末尾提示「还有 N 条更早回执」；标题使用稳定的 agent 名而不是 UUID 短码。

回执分四类标签：`回执`（子代理终态）、`回收`（容量回收通知）、`待回报`（watchdog 检查单）、`超时提醒`（同一检查单的再次提醒）。检查单与提醒是独立标签，不会被误当成子代理终态。

### 3.5 超时看板（watchdog）

宿主内常驻观察循环（默认 15 秒一次，`unref` 不影响退出）：

- 派发超过 30 分钟（`SUPERVISOR_DELEGATION_TIMEOUT_MS`）未汇报即生成检查单，并在 `supervisor_status` 的 `checks` 中列出；
- 同一张检查单最多提醒 3 次（`SUPERVISOR_MAX_CHECK_ATTEMPTS`，默认 3），到上限自动 resolve 为 `stalled`；下属已关闭时自动 resolve 为 `abandoned`；
- 主管用 `supervisor_check_report({ check_id, outcome })` 逐张关闭；
- 重启恢复：上一进程遗留的在途派发统一接管为 `recovering` 并对账宿主 agent 是否仍在运行，仍在跑的行不再被误标 `aborted`，结算后补发回调。

### 3.6 自检与校验

- `install.ps1` 是六步流程：检查 DSH 目录与 profile → 校验插件包完整性 → 读取 profile 配置 → 生成变更计划（`-DryRun` 到此为止）→ 备份并写入配置 → `pnpm install`；任一步失败自动回滚。
- `supervisor_status` 提供任务、待汇报数与未关闭检查单的实时自查；`supervisor_cleanup({ dry_run: true })` 可先预览可清理的记录。
- 开发侧自检：`dsh-supervisor-ui` 的 `node scripts/verify-client.mjs`（38 项断言）与全局 `node --check`。

### 3.7 guard：`wait_agent` 自动挂载

`self-work-guard` 监听宿主 `agent/created`，并在插件 `apply` 时扫描已存活 agent 补装 guard；DSH 重启后以 resume 恢复的会话也能恢复屏蔽，幂等。被派发的会话不会因为 `wait_agent` 而卡住自己。

## 4. 工具一览

| 工具 | 作用 |
| --- | --- |
| `supervisor_enable` | 启用/停用当前会话的主管模式 |
| `supervisor_dispatch` | 派发一个执行子代理 |
| `supervisor_dispatch_batch` | 批量派发（≤ 20 项） |
| `supervisor_status` | 查看任务、待汇报数、未关闭检查单 |
| `supervisor_report` | 子代理向主管汇报（`running/resumed/stalled/done/blocked/need-approval`） |
| `supervisor_check_report` | 关闭 watchdog 检查单 |
| `supervisor_set_rules` | 设置全局/本会话规则与 directive |
| `supervisor_cancel` | 取消在途派发并关闭登记 |
| `supervisor_cleanup` | 按保留期清理已关闭记录与过期检查单 |
| `supervisor_archive` / `supervisor_unarchive` | 批量归档子代理会话（只写标记，不删数据）/ 回滚 |
| `supervisor_purge` | 排队 + detached helper：DSH 正常退出后清理会话目录与 catalog 事件 |

状态根目录 `SUPERVISOR_HOME`（默认 `%USERPROFILE%\.dsh\supervisor`）：

```
supervisor/
├── registry.json          会话注册表
├── settings.json          全局规则与 directive
├── sessions/<id>.json     每会话规则、检查单、检查日志
├── subordinates/<id>.json 派发记录
└── reports.jsonl          汇报追加日志
```

## 5. 目录结构

```
.
├── README.md                    本文件
├── README-安装.md               详细安装/卸载说明（面向使用者）
├── VERSION.txt                  分发包版本、0.1.3 变更、sha256 校验方法
├── install.ps1                  安装脚本（PowerShell 5.1 兼容、幂等、失败回滚）
├── uninstall.ps1                卸载脚本
├── dsh-supervisor/              主管插件（主机侧）
│   ├── index.js
│   ├── package.json
│   ├── cordis.patch.yml
│   ├── README.md                插件级文档：工具表、容量回收、状态目录、环境变量
│   ├── src/                     runtime / dispatch / watchdog / notify / store / guard …
│   ├── lib/session-purge.mjs    purge 的 detached 辅助进程
│   ├── docs/                    设计、集成、汇报协议、清理队列、故障诊断
│   └── test/                    node --test 用例
├── dsh-supervisor-ui/           回执面板客户端插件
│   ├── index.js  lib/client.js  lib/supervisor-session.js
│   ├── scripts/build-client.mjs  scripts/verify-client.mjs
│   └── locale/ (zh, en)  icon.svg
└── dsh-supervisor-envelope/     回执小信封客户端插件
    ├── index.js  lib/client.js
    └── locale/ (zh, en)  icon.svg
```

运行时不读取 `test/`、`docs/`、`scripts/`，它们随包发布是为了可审计、可复现。

## 6. 安装

### 6.1 前置条件

- Windows 10 / 11，PowerShell 5.1+（系统自带即可）。
- **DSH ≥ 0.2.1-rc.5**；本包在 **DSH 0.2.2-rc.5** 上打包与验证。
- DSH 至少启动过一次，profile 目录存在（如 `%USERPROFILE%\.dsh\profiles\desktop`）。
- Node.js ≥ 22 与 pnpm，或直接使用 DSH 自带运行时（脚本会自动探测，通常无需单独安装）。
- 三个插件都是本地包，无外部 npm 依赖；仅当脚本回退到 `npx pnpm` 时才需要临时联网。

### 6.2 解压并预览

把 zip 完整解压到普通目录（`install.ps1` 需要同级的三个插件目录，不要单独拷出脚本）：

```powershell
cd "$env:USERPROFILE\Downloads\dsh-supervisor-plugin-v0.1.3"
powershell -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
```

`-DryRun` 只打印计划，不写文件、不执行 pnpm。确认 DSH_HOME、profile、插件目标目录与依赖路径都正确。

### 6.3 正式安装

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

可选参数：`-Profile <名称>`（默认 `desktop`）、`-DshHome <目录>`（默认 `%USERPROFILE%\.dsh`，或环境变量 `DSH_HOME`）。看到 `安装完成！` 后**完全退出 DSH 再启动**。

脚本会写三处：把插件复制到 `%USERPROFILE%\.dsh\plugins\tenon-supervisor\`；在 profile `package.json` 写入三项 `file:` 依赖并追加到 `dsh.profile.bundles`（写前备份为 `package.json.bak-tenon-<时间戳>`）；在 profile 目录执行 `pnpm install`。脚本幂等，重复运行只会刷新文件并再生成一份备份。

### 6.4 安装后验证

1. 重启 DSH，新建会话，工具列表应出现 `supervisor_status` / `supervisor_dispatch` / `supervisor_report` 等 `supervisor_*` 工具；
2. 派发一个子代理，会话区左上角应出现回执小信封（数秒后淡出）；
3. 可选：`Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\package.json" -Raw`，确认三项 `file:` 依赖与 bundles。

### 6.5 回滚

任选其一：

```powershell
# 方式一：把最近的备份复制回去，再重装依赖
Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\package.json.bak-tenon-*" `
          "$env:USERPROFILE\.dsh\profiles\desktop\package.json" -Force
cd "$env:USERPROFILE\.dsh\profiles\desktop"; pnpm install
```

方式二：重新运行 `install.ps1`（脚本幂等，会刷新到当前包版本）。方式三：按下一节卸载。回滚后同样需要重启 DSH。

## 7. 卸载

```powershell
cd "解压目录"
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

- 从 `dependencies` 与 `dsh.profile.bundles` 移除三项，执行 `pnpm install`，配置备份为 `package.json.bak-tenon-uninstall-<时间戳>`；
- 默认**保留**插件文件并打印路径，确认不再使用后可手动删除，或加 `-RemovePluginFiles` 自动删除；
- 状态目录 `%USERPROFILE%\.dsh\supervisor` 不会自动删除，需要时手动清理；
- 卸载后重启 DSH。

## 8. 界面说明（本包不含截图）

为避免仓库体积膨胀，本包不附带截图，界面行为用文字描述：

- **小信封**：会话区左上角，浅色圆角卡片，标题为 agent 名，正文为该条回执摘要，数秒后自动淡出；鼠标移入暂停淡出。
- **回执面板**：抽屉式列表，每条含彩色左边条 + 徽章（`回执` / `回收` / `待回报` / `超时提醒`）+ 摘要 + 时间；分组标题显示总数与「还有 N 条更早回执」。
- **对比度**：检查徽章与检查单文字使用 60% 品牌色 + 40% label-primary 的混合，浅色 7.58:1、深色 8.07:1；提醒徽章浅色 4.87:1、深色 6.47:1，均高于 WCAG AA 的 4.5:1。

## 9. 版本与变更

### v0.1.3（当前）

1. **guard 自动挂载**：监听宿主 `agent/created` 并在插件 `apply` 时补装 `wait_agent` guard，DSH 重启后 resume 恢复的会话也能恢复屏蔽；幂等。
2. **重启恢复不误标 aborted**：遗留的在途派发统一接管为 `recovering` 并对账宿主 agent，仍在跑的行等待真正结算后补发回调。
3. **僵尸检查单收敛**：同一张检查单最多提醒 3 次（`SUPERVISOR_MAX_CHECK_ATTEMPTS`），到上限 resolve 为 `stalled`，下属已关闭时 resolve 为 `abandoned`，不再每 30 分钟无限重发。
4. **检查单与提醒进回执面板**：`supervisor-check` / `supervisor-reminder` 分别显示「待回报」「超时提醒」徽章，带左侧色条与摘要。
5. **徽章对比度修正**：检查徽章由纯品牌色（浅色约 4.50:1，卡线）改为 60% 品牌色 + 40% label-primary，浅色 7.58:1、深色 8.07:1。

### 更早版本

- **v0.1.2**：`wait_agent` guard 自动挂载；回执信封分组/排序/命名修复（每组最新 3 条、按时间倒序、显示 total、稳定 agent 名）。
- **v0.1.1**：容量回收 `evictIdleOnCapacity`、状态读缓存、`supervisor_cleanup`、运行时异常告警（含工具错误不告警的边界）、不丢回调。

变更细节与逐版本打包说明见 `VERSION.txt`；安装/卸载排错见 `README-安装.md`。

## 10. 兼容性

| 项 | 要求 |
| --- | --- |
| DSH | ≥ 0.2.1-rc.5（三个插件的 `engines.dsh`）；本包在 **0.2.2-rc.5** 上打包并验证 |
| Node.js | ≥ 22（`@local/dsh-supervisor` 的 `engines.node`）；DSH 自带运行时即可 |
| 操作系统 | 安装/卸载脚本为 Windows PowerShell 5.1+；插件本体是纯 JS，不依赖 Windows API |
| 依赖 | 无第三方 npm 依赖；`pnpm install` 只建立 `file:` 本地链接 |

## 11. 已知限制

- **安装/卸载脚本仅面向 Windows PowerShell**。插件本体（host 插件 + Web 客户端 bundle）本身跨平台，Linux/macOS 需手动把三个目录挂到 profile 的 `dependencies` 与 `dsh.profile.bundles` 后运行 `pnpm install`。
- **本包只提供安装器，不会自动装进真实 profile**：必须由使用者执行 `install.ps1`（或手动挂载）。因此「装好即可用」指脚本成功执行 + 重启 DSH，而不是解压即生效。
- **v0.1.3 的运行时表现未在真实 profile 中复测**：本轮打包只做了语法检查、单元测试与 zip 复核，未把 v0.1.3 装入真实 profile 观察插件加载与 UI 面板。对比度数字来自近似 token 的浏览器实测，非 DSH 运行时真实主题。
- `supervisor_purge` 会在 DSH 正常退出后由独立 node 子进程重写会话日志，属设计行为，使用前请知悉；DSH 运行中不会写日志。
- 调试开关：`install.ps1 -SkipPnpmInstall` 跳过依赖安装，仅用于离线检查或自动化测试，正式安装不要加。
- `test/` 与 `docs/` 随包发布（`files` 字段刻意保留），运行时不需要；`dsh-supervisor-envelope` 的 `client.test.js` 不在包内。
- 派发 `name` 走宿主原生 spawn 命名，若宿主返回 `UNSUPPORTED_CAPABILITY` 可省略 `name`；工具 schema 使用宽泛的 `additionalProperties: true`，字段级校验在 execute 内完成。
- `dsh-supervisor` 的测试中有若干环境依赖用例（宿主源码路径、真实会话日志未设置时自动 skip）。

## 12. 开发与自测

```powershell
node --check dsh-supervisor/index.js
node --test dsh-supervisor/test/core.test.mjs
node --test dsh-supervisor/test/supervisor.test.mjs dsh-supervisor/test/runtime-events.test.mjs
node dsh-supervisor-ui/scripts/verify-client.mjs
```

`list-routing.test.mjs` 与 `purge-e2e.mjs` 需要环境变量 `DSH_SUBAGENT_SRC`、`DSH_LIST_AGENTS_SRC`、`JIN_BRIDGE`、`DSH_PURGE_TEST_LOG` 指向真实宿主源码/日志，未设置时相关断言自动 skip。

## 13. 许可

MIT，见 [LICENSE](LICENSE)。
