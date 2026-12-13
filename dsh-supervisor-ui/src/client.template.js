// Run node scripts/build-client.mjs after changing this template or the parser.
//
// 标题栏“主管”按钮已按用户要求移除：本插件不再向任何 slot 注册入口，
// 也不读取/隐藏其他插件的按钮。回执入口统一由 dsh-supervisor-envelope
// 在 conversation.session.header.utilities 的 order:-10 位置提供。
// lib/supervisor-session.js 仍是回执解析与主管识别启发式的唯一权威来源，
// 继续原样内联在下方标记处，供构建校验与 envelope 侧对照。
window.__ModuleLoader__.load({
  id: 'dsh-supervisor-ui',
  factory(require) {
    //@@SUPERVISOR_SESSION@@

    return {
      name: 'dsh-supervisor-ui',
      // 不再注入 slots/sessions：没有入口就没有订阅，也就没有需要清理的资源。
      apply() {},
    }
  },
})