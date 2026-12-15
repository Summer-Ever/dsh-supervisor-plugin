# 主管

「主管」把普通会话变成可派发、可追踪的多代理编排中枢：主管用 `supervisor_dispatch` 或 `supervisor_dispatch_batch` 派发执行子代理，子代理完成、异常或取消时自动回调，无需轮询。

主要能力：派发与批量派发、自动回调、回执面板（终态回执弹出提示，运行中静默登记）、watchdog 检查单（超时未汇报时开单提醒）、`supervisor_status` 在途看板，以及 `supervisor_cleanup` 清理队列（`supervisor_purge` 已移除，插件不再改写会话日志）。

「回执」是子代理回报给主管的凭证：主管侧看到回调，Web 端由合并后的客户端把回执渲染成聊天流分割线与会话标题栏入口。

关闭方式：在插件管理器中停用「主管」；只停 watchdog 可把配置里的 watch 设为 false；只关闭当前会话可调用 supervisor_enable 并传 enabled: false。
