# 备份清单 backup-20261215-195231

- 备份时间：2026-12-15 19:52:31 (Asia/Shanghai)
- 仓库：C:\Users\32166\Documents\deepseek-harness\default-workspace\dsh-supervisor-plugin
- 分支：main
- 生成方式：git diff HEAD 输出 + git ls-files --others --exclude-standard 列出的全部未跟踪文件原样复制

## 1. 已跟踪文件改动（完整 git diff HEAD）
- 文件：diff-HEAD.patch（277 行，22045 字节）
- 涉及文件：.gitignore、lib/client.js、src/routes.mjs、src/store.mjs

## 2. 未跟踪文件原样副本（untracked/ 下保持原相对路径）
- untracked/test/global-presets.test.mjs
- untracked/test/global-presets-backfill.test.mjs
- untracked/artifacts/RELEASE_NOTES.md
- untracked/artifacts/SHA256SUMS.txt
- untracked/artifacts/downloaded-SHA256SUMS.txt
- untracked/artifacts/backup-20261215-195231/diff-HEAD.patch（备份目录自身被列出时产生的自指副本，内容同 diff-HEAD.patch）

## 3. 未执行事项
- 未运行测试套件；未修改 package.json 版本号；未改动源码逻辑；未 push。
