# 主管 · DeepSeek Harness 插件 v0.2.2

在一个会话里拆分任务、派发子代理并验收结果。主机端跟踪派发和超时，Web 端在聊天流里显示回执分割线，点击会话标题栏入口可以查看回执面板。两端随 `@local/dsh-supervisor` 一个包加载。

## 安装与升级

需要 DSH `>=0.3.0-rc.1`、Node.js `>=22`。从 [v0.2.2 发布页](https://github.com/Summer-Ever/dsh-supervisor-plugin/releases/tag/v0.2.2) 下载 ZIP 或 TGZ 并核对 SHA256SUMS.txt。解压到固定位置，在 DSH「插件 → 添加插件」选择含 `package.json` 的 `package` 目录。使用源码时直接选择仓库根目录。

**从 v0.1.x 升级**时先等在途任务结束，备份状态，在插件管理器移除旧 UI、信封和主机包，再添加新版。旧版 PowerShell 安装脚本已移除。见 [安装、验证与回退指南](README-安装.md)。

## 第一次派发

在新会话中输入以下要求，即可用只读任务检查回调。

> 启用主管模式，派一名子代理只读检查项目 README，列出安装前提并给出原文行号。收到回执后核对行号并汇总。

| 阶段 | 工具与用途 |
| --- | --- |
| 启用 | `supervisor_enable` 开启当前会话，传 `enabled: false` 可关闭。`supervisor_set_rules` 管理规则。 |
| 派发 | `supervisor_dispatch` 指定任务、范围与验收标准。`supervisor_dispatch_batch` 每批最多 20 项。 |
| 跟踪 | `supervisor_report` 供下属汇报，`done` 结束登记。`supervisor_status` 查看状态，`supervisor_check_report` 处理超时检查单。 |
| 验收 | `supervisor_review` 记录证据和结论。需要补验时可用 `previous_id` 关联上一轮。`supervisor_cancel` 取消在途任务。 |
| 维护 | `supervisor_archive` 和 `supervisor_unarchive` 管理归档。`supervisor_cleanup` 可先用 `dry_run: true` 预览过期记录。 |

发布包不预置私人会话，升级前请用 `SUPERVISOR_ARCHIVE_PROTECTED` 指定需要额外保护的会话。派发内容与回执可能包含项目数据。状态默认位于 `$DSH_HOME/supervisor`，可用 `SUPERVISOR_HOME` 指定其他目录。请勿在规则或任务中放入密钥。原先用于彻底清除子会话日志的工具（重写父会话日志、移走会话目录与 projcache）已整体移除：它缺少归属校验、运行中校验、保护名单校验与预演开关，可能误删其他主管的子会话甚至当前会话自身。移除后插件不再改写会话日志、不再移走会话目录或 projcache，`supervisor_archive` 只写归档标记、不删日志；因此也失去了「彻底删除子会话日志与面板行」的能力，面板里归档过的子代理行会永久保留，只能用 `supervisor_unarchive` 恢复列表可见性。

## 开发与验证

在干净的源码目录执行 `node --test "test/*.test.mjs" "test/*.test.js"`。依赖外部宿主源码的用例可能跳过。使用 `npm pack --ignore-scripts` 生成本地安装包，无需发布到 npm。

[MIT 许可证](LICENSE)
