# 主管 v0.2.2 安装、升级与回退

## 校验和解压

从 [发布页](https://github.com/Summer-Ever/dsh-supervisor-plugin/releases/tag/v0.2.2) 下载 `SHA256SUMS.txt` 和任一安装包。两个包的内容相同。在下载目录执行对应命令，核对输出与清单中同名文件的哈希，若不一致请停止安装。

```powershell
Get-FileHash .\dsh-supervisor-0.2.2.zip -Algorithm SHA256
# 或
Get-FileHash .\dsh-supervisor-0.2.2.tgz -Algorithm SHA256
```

ZIP 可直接解压。使用 TGZ 时，在空目录执行 `tar -xzf <压缩包路径>`。将解出的 `package` 目录放到长期保留的位置，本地安装会链接该目录。

## 从旧版本升级

1. 确认 DSH 满足 `>=0.3.0-rc.1` 且 Node.js 满足 `>=22`。等待派发结束，保留旧包并备份主管状态目录和当前配置。
2. 在插件管理器依次移除旧的 `dsh-supervisor-ui`、`dsh-supervisor-envelope` 和 `@local/dsh-supervisor`（仅处理已安装的条目）。从单包版升级只需移除旧单包。若遇到受管条目无法移除，先核实来源，避免同时加载两套插件。
3. 按下节安装到新目录。无需运行旧版安装脚本或手改 profile。

## 添加和验证

1. 在 DSH「插件 → 添加插件」选择包含 `package.json`、`index.js`、`cordis.patch.yml` 的本地目录。也可请 DSH 用 `plugin_manager` 的 `install_bundle` 安装该目录的绝对路径。
2. 确认「主管」已启用，检查安装结果和警告。若提示需要重启，保存工作后按提示操作。出现版本冲突时先检查宿主版本。
3. 新建会话，要求启用主管、调用 `supervisor_status` 并派发一个只读任务。核对完成回调和标题栏回执。若工具可用但面板未显示，检查 Web 客户端加载状态和旧插件是否仍在运行。

## 卸载与回退

等待任务结束后，在插件管理器移除「主管」。确认链接已解除再清理安装目录。需要回退时恢复与旧版兼容的 DSH 环境，按旧版发布页说明重新安装保留的版本。恢复状态前请另存当前数据，避免覆盖新增记录。
