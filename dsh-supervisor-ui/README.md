# 主管回执

会话头部 `conversation.session.header.utilities` 的 `supervisor-panel` 入口通过 React Portal 在 document.body 显示最近 20 条回执。点击两行摘要可展开收到的原文，包括 details 和建议动作。仅展示客户端已加载窗口，不恢复上游截断内容。

识别依据是本会话的 callback / eviction 消息；普通消息模仿标签可能误识别，无回执不代表不是主管。入口不授权任何操作，不读宿主注册表。会话切换重置面板，关闭即退订。

修改模板或解析模块后执行：

```powershell
node scripts/build-client.mjs
node --check lib/client.js
node --test scripts/verify-client.mjs
```

测试使用模拟加载器和组件钩子；真实宿主加载、视觉布局和会话切换需要另行刷新 GUI 确认。
