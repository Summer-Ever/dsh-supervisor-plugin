# 主管模式插件包（Tenon Supervisor Plugin）安装说明

版本 **v0.1.3** · 适用于 Windows 上的 DeepSeek Harness（DSH）

---

## 1. 这是什么

这是一套本地 DSH 插件（bundle），装好后你的 DSH 会话会获得「主管模式」能力：

| 插件 | 包名 | 作用 |
| --- | --- | --- |
| `dsh-supervisor` | `@local/dsh-supervisor` | 主管协议、子代理派发与自动回调、watchdog 观察循环、归档/清理 |
| `dsh-supervisor-ui` | `dsh-supervisor-ui` | 会话级主管回执面板（Web 端） |
| `dsh-supervisor-envelope` | `dsh-supervisor-envelope` | 把主管回执从聊天流里摘出来，显示为左上角自动淡出的小信封 |

安装后，新建会话里应能看到 `supervisor_status`、`supervisor_dispatch`、`supervisor_report` 等
`supervisor_*` 工具，以及主管回执 UI。

## 2. 前置条件

- Windows 10 / 11，PowerShell 5.1 或更高（系统自带即可）。
- **DSH ≥ 0.2.1-rc.5**。本包在 **DSH 0.2.2-rc.5** 上打包与验证。
- DSH **至少启动过一次**，并且存在 profile 目录，例如：
  `%USERPROFILE%\.dsh\profiles\desktop`
- Node.js 22+ 与 pnpm，**或者**使用 DSH 自带运行时（安装脚本会自动查找，通常无需单独安装）。
- 不需要联网：三个插件都是本地包，没有外部 npm 依赖。只有脚本退回到 `npx pnpm`
  时才会临时下载 pnpm。

## 3. 压缩包内容

```
dsh-supervisor\              主管插件（含 src、test、docs、lib）
dsh-supervisor-envelope\     回执信封客户端插件
dsh-supervisor-ui\           回执面板客户端插件
install.ps1                  安装脚本
uninstall.ps1                卸载脚本
README-安装.md               本文件
VERSION.txt                  版本、打包说明与 sha256 校验方法
```

## 4. 安装步骤

### 4.1 解压

把 zip **完整解压**到一个普通目录，例如：

```
%USERPROFILE%\Downloads\Tenon-Supervisor-Plugin-v0.1.3
```

不要只把 `install.ps1` 单独拷出来运行——脚本需要同级的三个插件目录。

### 4.2 打开 PowerShell

按 `Win + R`，输入 `powershell` 回车；或在解压目录空白处按住 `Shift` 右键 →
「在此处打开 PowerShell 窗口」。

### 4.3 先预览（推荐）

```powershell
cd "%USERPROFILE%\Downloads\Tenon-Supervisor-Plugin-v0.1.3"
powershell -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
```

`-DryRun` 只打印将要做的事，不写任何文件、不执行 pnpm。确认 DSH_HOME、profile、
插件目标目录和依赖路径都正确。

### 4.4 正式安装

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

如果你的 profile 不叫 `desktop`：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Profile 你的profile名
```

如果 DSH 主目录不在默认位置（`%USERPROFILE%\.dsh`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -DshHome "D:\dsh-home"
```

看到 `安装完成！` 后，**完全退出 DSH 并重新启动**。

### 4.5 脚本做了什么

1. 校验 `DSH_HOME`、`profiles`、指定 profile 与 `package.json` 是否存在。
2. 把 profile 的 `package.json` 备份为 `package.json.bak-tenon-<时间戳>`。
3. 把三个插件复制到 `%USERPROFILE%\.dsh\plugins\tenon-supervisor\<插件目录>`。
4. 在 profile 的 `dependencies` 写入三项 `file:` 绝对路径（正斜杠），保留其他依赖。
5. 把 `@local/dsh-supervisor`、`dsh-supervisor-ui`、`dsh-supervisor-envelope`
   追加到 `dsh.profile.bundles`（已存在则跳过）。
6. 在 profile 目录执行 `pnpm install`：优先使用 DSH 自带运行时
   （`DSH_HOME\dsh-runtimes\...` 或安装目录 `resources\runtime\...` 里的 node + pnpm），
   其次用 PATH 上的 pnpm，最后尝试 `npx pnpm`。

脚本是**幂等**的：重复运行不会重复添加依赖或 bundle，只会刷新插件文件并再生成一份备份。
任何一步失败都会还原 `package.json` 备份、清理本次新建的插件目录，并打印具体原因。

## 5. 验证安装

1. 完全退出并重启 DSH。
2. 新建一个会话，问主管「列出 supervisor 工具」，或直接看工具列表里是否有
   `supervisor_status` / `supervisor_dispatch` / `supervisor_report`。
3. 让主管派发一个子代理，会话区左上角应出现主管回执信封（几秒后自动淡出）。
4. 检查 profile 配置（可选）：

```powershell
Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\package.json" -Raw
```

应能看到：

```json
"@local/dsh-supervisor": "file:<盘符>:/Users/<用户名>/.dsh/plugins/tenon-supervisor/dsh-supervisor",
"dsh-supervisor-ui": "file:<盘符>:/Users/<用户名>/.dsh/plugins/tenon-supervisor/dsh-supervisor-ui",
"dsh-supervisor-envelope": "file:<盘符>:/Users/<用户名>/.dsh/plugins/tenon-supervisor/dsh-supervisor-envelope"
```

以及 `dsh.profile.bundles` 中包含这三个名字。

## 6. 卸载

```powershell
cd "解压目录"
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

- 脚本会从 `dependencies` 和 `dsh.profile.bundles` 中移除三项，执行 `pnpm install`，
  并把配置备份为 `package.json.bak-tenon-uninstall-<时间戳>`。
- 默认**保留**插件文件，并在结束时打印目录路径；确认不再使用后可手动删除，
  或卸载时加 `-RemovePluginFiles` 自动删除。
- 卸载后同样需要重启 DSH。
- 运行状态目录 `%USERPROFILE%\.dsh\supervisor` 不会被自动删除，可按需手动清理。

## 7. 常见问题

**Q1：提示「无法加载文件 … 因为在此系统上禁止运行脚本」**
用 `powershell -ExecutionPolicy Bypass -File .\install.ps1` 运行，不要直接双击 `.ps1`。

**Q2：提示未找到 pnpm**
脚本会依次查找 DSH 自带运行时、PATH 上的 pnpm、npx。全都找不到时：

- 安装 Node.js 22+（自带 npm/npx），或
- 在 profile 目录手动执行 `pnpm install`，或
- 设置环境变量 `DSH_PNPM` 指向 `pnpm.cjs` 后重跑脚本。

**Q3：提示 profile 不存在**
脚本会列出可用 profile。用 `-Profile <名称>` 指定，例如 `-Profile work`。
如果列表为空，先启动一次 DSH 让它初始化 profile。

**Q4：装完没反应 / 看不到 supervisor_* 工具**
- 必须**完全退出** DSH 再启动（不是只关窗口）。
- 检查 profile 的 `package.json` 是否真的写入了三项依赖和 bundles。
- 看 `pnpm install` 是否成功；失败时脚本会回滚并报错。
- 确认 DSH 版本 ≥ 0.2.1-rc.5。

**Q5：pnpm install 很慢或需要联网**
首次安装可能解析依赖；本包本身没有外部依赖。若公司网络限制 npm registry，
可先配置好 pnpm 镜像，或在能联网的环境完成后再复制整个 profile。

**Q6：安装路径有空格或中文可以吗？**
可以。脚本会写成 `file:C:/...` 形式，空格无需转义。

**Q7：重复安装会出问题吗？**
不会。脚本幂等：覆盖插件文件、更新依赖值、bundle 去重，并生成新的备份。

**Q8：想手动回滚**
把 profile 目录下最新的 `package.json.bak-tenon-*` 复制回 `package.json`，
然后在 profile 目录执行一次 `pnpm install`。

**Q9：DSH 升级后插件失效**
升级 DSH 后重新运行一次 `install.ps1`（或 `pnpm install`）即可，配置会保留。

## 8. 安全说明

- 三个插件都是**本地插件**，不发送遥测、不访问网络、不修改 DSH 安装目录。
- 安装会写入：
  - profile 的 `package.json`（写入前有备份）；
  - `%USERPROFILE%\.dsh\plugins\tenon-supervisor\`（插件文件）；
  - profile 的 `node_modules`（由 pnpm 创建）。
- 运行时会写入 `%USERPROFILE%\.dsh\supervisor\`（主管状态、回执、归档、清理队列）。
- `supervisor_purge` / `supervisor_archive` 等功能会在 DSH 退出后由独立的 node 子进程
  重写会话日志文件；这是插件设计行为，使用前请知悉。
- 卸载脚本不会删除 `~/.dsh/supervisor` 下的运行状态。

## 9. 校验压缩包

发布方会单独给出 zip 的 SHA256。收到后在本机核对：

```powershell
Get-FileHash .\Tenon-Supervisor-Plugin-v0.1.3.zip -Algorithm SHA256
```

或：

```cmd
certutil -hashfile Tenon-Supervisor-Plugin-v0.1.3.zip SHA256
```

把输出与发布方给出的哈希逐字比对（大小写不敏感）。哈希无法写进 zip 内部的
`VERSION.txt`（写进去会改变 zip 内容），因此由发布方随包单独提供，详见 `VERSION.txt`。

## 10. 版本

| 组件 | 版本 |
| --- | --- |
| dsh-supervisor（`@local/dsh-supervisor`） | 0.1.1 |
| dsh-supervisor-ui | 0.1.0 |
| dsh-supervisor-envelope | 0.1.0 |
| 分发包 | 0.1.3 |

0.1.3 变更：

- `dsh-supervisor`：重启恢复改为 `recovering` + 对账，进程重启期间仍在跑的派发不再被误标 `aborted`，恢复后会补发完成回调。
- `dsh-supervisor`：watchdog 僵尸检查单收敛——同一张检查单最多提醒 3 次（`SUPERVISOR_MAX_CHECK_ATTEMPTS`），达到上限或下属已关闭时自动 resolve（`stalled` / `abandoned`），不再每 30 分钟重发。
- `dsh-supervisor-envelope`：`supervisor-check` / `supervisor-reminder` 进回执面板，徽章分别为「待回报」「超时提醒」；检查徽章前景由纯品牌色（浅色仅 4.50:1）改为 60% 品牌色 + 40% label-primary，浅色 7.58:1、深色 8.07:1。
- 0.1.2 的 `wait_agent` guard 自动挂载、回执分组/排序/命名修复继续保留。

详见 `VERSION.txt`。
