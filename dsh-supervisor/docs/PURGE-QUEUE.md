# supervisor_purge：退出后自动清理子智能体

> 一句话：**DSH 还开着的时候排队，正常关闭后后台自动删，下次启动面板就干净了。** 不需要先退出再手敲命令。

## 为什么不能“真·在线删除”

- 子智能体面板的行来自会话日志里的 `type === "subagent/catalog"` 事件；要让它消失只能重写日志。
- DSH 运行期间会持续向 `sessions/<ws>/<sessionId>/session.v4.jsonl.zstd` 追加事件，**没有删除 API**。
  运行时重写会与追加写入冲突，轻则丢事件，重则损坏整个会话日志。
- 因此本插件把“删”拆成两步：**现在排队**（只写队列文件，绝不碰日志），
  **DSH 正常退出、日志不再被占用后**由 detached helper 执行重写。

## 用法

```js
supervisor_purge({ ids: ['<childId>', ...], keep: ['<childId>'], applyNow: false })
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `ids` | `string[]` | 要清理的子会话 childId（至少 1 个）。 |
| `keep` | `string[]` | 优先级最高：即使同时出现在 `ids` 里也保留。 |
| `applyNow` | `boolean` | 默认 `false`。仅影响 helper 拿到锁后是否再等 2s 冲刷写入；**不会**在 DSH 运行时提前执行。 |

返回示例：

```json
{
  "ok": true,
  "queued": 1,
  "ids": ["f07f6180-…"],
  "keep": [],
  "log": "%USERPROFILE%\\.dsh\\sessions\\<ws>\\session-<id>\\session.v4.jsonl.zstd",
  "queue_path": "%USERPROFILE%\\.dsh\\supervisor-purge-queue.json",
  "result_path": "%USERPROFILE%\\.dsh\\supervisor-purge-last-result.json",
  "helper_pid": 12345,
  "reused_helper": false,
  "apply_now": false,
  "dsh_pid": 28480,
  "pid_source": "self",
  "mode": "wait-dsh-exit"
}
```

- 重复调用会合并到同一队列并**复用仍在等待的 helper**（`reused_helper: true`），避免两个 helper 并发重写。
- 队列文件：`%USERPROFILE%\.dsh\supervisor-purge-queue.json`（`DSH_HOME` 优先）。
- 结果文件：`%USERPROFILE%\.dsh\supervisor-purge-last-result.json`；同时写一份到备份目录 `result.json`。
- 日志：`%USERPROFILE%\.dsh\logs\supervisor-purge.jsonl`（`wait-start` / `rewrite-plan` / `done` / 失败事件）。

## 执行时序

1. `supervisor_purge` 写队列，`spawn(node, [lib/session-purge.mjs, queuePath], { detached: true, stdio: 'ignore' })`。
   父进程（DSH）退出后 helper 继续运行；测试里用 `helperAliveAfterParentExit` 证明。
2. helper 每 **2s** 轮询 `dsh_pid` 是否存活（`tasklist` 为主，`kill(0)` 兜底），最多等 **12h**。
3. 进程消失后最多再等 2s 冲刷（期间每 100ms 尝试独占打开，能打开立即继续）。
4. 兜底确认：连续两次 `fs.openSync(log, 'r+')` 成功且 size 不变。
5. 重新读取**最新**日志 → 逐帧解码 → 只删 `type === "subagent/catalog"` 且 childId 命中的事件。
6. 备份原日志到 `~/.dsh/backups/purge-<ts>/session.v4.jsonl.zstd.bak` + `manifest.json`。
7. 32 行/帧重新压缩写回 → 重新解码校验（坏帧 0、事件数一致、非 catalog 内容 SHA-256 一致、命中 catalog 已消失）。
8. 校验通过才移动 `sessions/<ws>/<id>` 与 `storages/session_projcache/sessions/<id>.json` 到备份目录；失败则**先把备份拷回原位**再报错。
9. 写 `result.json` 后退出。

> **日志仍被占用时 helper 一个字节都不写**：e2e 里用 PowerShell `FileShare.None` 持有日志，期间断言 `logUnchangedWhileLocked`、`resultAbsentWhileLocked` 均为 true。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（含 `noop-already-purged` 幂等空跑）。 |
| 2 | 参数/队列错误。 |
| 3 | 等待超时（12h 内日志一直没释放），**未写日志**。 |
| 4 | 执行失败：坏帧、校验失败已回滚、其它异常。 |

## 失败恢复（回滚）

备份目录 `~/.dsh/backups/purge-<ts>/` 内含：

```
purge-<ts>/
├── session.v4.jsonl.zstd.bak   # 重写前的完整日志
├── manifest.json               # 原路径、删除的事件、计数、回滚命令
├── result.json                 # 执行结果
├── sessions/<ws>/<id>/         # 被移走的会话目录
└── projcache/                  # 被移走的 session_projcache JSON
```

- 校验失败时 helper 已自动把 `.bak` 拷回原日志，并返回 `reason: "verify-failed-rolled-back"`。
- 手工回滚：把 `session.v4.jsonl.zstd.bak` 拷回 `manifest.json` 里的 `log`，再按 `sessions/`、`projcache/` 结构把文件移回原位。
- 目录/缓存移动失败只会记录在 `missing_storage`，不影响日志已重写的结果；可重跑（幂等）再次清理。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_HOME` | `%USERPROFILE%\.dsh` | 队列/结果/备份根目录。 |
| `DSH_NODE` | 打包 runtime → `where node` → 自身 | 启动 helper 的 node 可执行文件。 |
| `DSH_PURGE_DSH_PID` | 自动（自身/父进程 image 为 `DeepSeek Harness.exe`） | 显式指定要等待的 DSH 宿主 pid。 |
| `PURGE_POLL_MS` | `2000` | 轮询间隔。 |
| `PURGE_MAX_WAIT_MS` | `43200000`（12h） | 最长等待。 |
| `PURGE_FLUSH_MS` | `2000` | 进程消失后的冲刷等待。 |
| `PURGE_FALLBACK_MS` / `PURGE_FALLBACK_NEED` | `3000` / `3` | 拿不到 pid 时连续 N 次稳定可独占打开。 |

## 已验证的数字（2026-12-13，真实日志副本）

- 副本：`session-39c47c59-…/session.v4.jsonl.zstd` 原始 12,890,769 B / 6,937 帧 / 13,306 事件 / 32 个 catalog id。
- 用例：先剔掉本会话自己的 catalog 事件（31 个），保留 4 个 keep，清理 27 个。
- 结果：`catalog 31 → 4`，事件 `13,305 → 13,278`（**-27**），`bad_frames 0`，`dirs_moved 27`，`projcache_moved 27`，备份 8,782,002 B，非 catalog 内容哈希一致。
- detached 证明：`helperAliveAfterParentExit: true`（driver 父进程退出后 helper 仍在跑）。
- 全程只碰 `%TEMP%` 副本，未触碰真实 `~/.dsh/sessions`。

## 已知限制

- **真实 DSH 是 Node/Electron**：Node 之间 `fs.openSync(file,'r+')` 不会失败（libuv 共享读写），
  所以“独占打开”只能作为兜底；真正保证安全的是**等待宿主 pid 退出**。
- 释放后到 `result.json` 完成约 3.2s（13k 帧解码 + 压缩 + 二次校验 + 27 个目录移动），
  其中检测进程消失受 `taskkill`/进程退出的实际延迟影响；不是 2s 内。
- 帧切分依赖 zstd magic 扫描；压缩流里出现魔数属于极小概率误判，真出现会走 `bad-frames` 拒绝重写（不损坏原文件）。
- 若 DSH 崩溃（非正常退出），helper 仍会等 pid 消失后执行；日志可能有尾部残缺，坏帧非 0 时安全放弃。
