function paramSchema(properties, required = []) {
  return { type: 'object', properties, additionalProperties: false, ...(required.length ? { required } : {}) }
}

const DISPATCH_PROPERTIES = {
  task: { type: 'string', description: '要派发给执行子代理的完整任务描述' },
  label: { type: 'string', description: '任务短标签，用于列表显示' },
  name: { type: 'string', description: '子代理名称（小写字母/数字/连字符）' },
  provider: { type: 'string', description: '子代理模型 provider，可省略以继承父会话' },
  model: { type: 'string', description: '子代理模型 id，可省略以继承父会话' },
  reasoning_effort: { type: 'string', description: '推理强度，例如 low/high/max' },
  agent_preset: { type: 'string', description: '子代理使用的 agent preset id' },
  max_depth: { type: 'integer', minimum: 0, description: '子代理最大委派深度，默认由插件配置决定' },
  cwd: { type: 'string', description: '子代理初始工作目录' },
}

export const TOOL_SCHEMAS = {
  supervisor_enable: paramSchema({
    label: { type: 'string', description: '主管角色名，例如“软件开发主管”' },
    enabled: { type: 'boolean', description: '是否启用主管协议，默认 true' },
  }),
  supervisor_dispatch: paramSchema(DISPATCH_PROPERTIES, ['task']),
  supervisor_dispatch_batch: paramSchema({
    tasks: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: paramSchema(DISPATCH_PROPERTIES, ['task']),
      description: '要并行派发的任务列表，最多 20 项',
    },
  }, ['tasks']),
  supervisor_status: paramSchema({
    child_id: { type: 'string', description: '只查看某个下属会话' },
    include_closed: { type: 'boolean', description: '是否包含已关闭任务' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数，默认 50' },
  }),
  supervisor_report: paramSchema({
    outcome: { type: 'string', enum: ['running', 'resumed', 'stalled', 'done', 'blocked', 'need-approval'] },
    summary: { type: 'string', description: '本次汇报摘要' },
    details: { type: 'string', description: '可选补充细节' },
  }, ['outcome', 'summary']),
  supervisor_check_report: paramSchema({
    check_id: { type: 'string', description: 'watchdog 检查单 ID' },
    outcome: { type: 'string', enum: ['running', 'resumed', 'stalled', 'done'] },
    note: { type: 'string', description: '可选备注' },
  }, ['check_id', 'outcome']),
  supervisor_set_rules: paramSchema({
    scope: { type: 'string', enum: ['local', 'global'] },
    rules: { type: 'array', items: { type: 'string' }, maxItems: 50, description: '规则列表，每条最多 2000 字' },
    directive: { type: 'string', description: '可选的主管指令/人格说明' },
  }, ['scope']),
  supervisor_cancel: paramSchema({
    child_id: { type: 'string', description: '要取消的下属会话 ID' },
  }, ['child_id']),
  supervisor_cleanup: paramSchema({
    older_than_days: { type: 'number', minimum: 0, maximum: 3650, description: '保留天数，默认 7：只清理 closedAt 早于该期限的已关闭下属记录，及更早的已解决检查单/检查日志' },
    dry_run: { type: 'boolean', description: '只统计不删除，默认 false' },
  }),
  supervisor_archive: paramSchema({
    dry_run: { type: 'boolean', description: '默认 true：只返回计划，不归档任何会话。真归档必须显式传 false' },
    name_pattern: { type: 'string', description: '按名字过滤；含正则元字符时按正则，否则按前缀（如 probe-、evict-empirical/）' },
    limit: { type: 'integer', minimum: 1, description: '单次最多归档多少个会话' },
    only_inactive: { type: 'boolean', description: '默认 true：只把 catalog 明确报告 inactive 的行纳入候选。false 额外允许 activity 未知的 diagnostic 行；running 守卫始终生效' },
  }),
  supervisor_unarchive: paramSchema({
    backup_path: { type: 'string', description: 'supervisor_archive 写出的备份文件绝对路径；与 session_ids 二选一' },
    session_ids: { type: 'array', items: { type: 'string' }, maxItems: 2000, description: '要取消归档的会话 id 列表；与 backup_path 二选一' },
    dry_run: { type: 'boolean', description: '默认 true：只返回将要恢复的清单，不写任何状态' },
  }),
  supervisor_purge: paramSchema({
    ids: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 2000,
      description: '要清理的 childId 列表（子代理会话 id）；命中的 subagent/catalog 事件会在 DSH 退出后被删除',
    },
    keep: {
      type: 'array',
      items: { type: 'string' },
      maxItems: 2000,
      description: '永不删除的 childId 列表；与 ids 同时命中时以 keep 为准',
    },
    applyNow: {
      type: 'boolean',
      description: '默认 false：只排队，等 DSH 正常退出后由后台 helper 执行；true：若宿主进程已退出则立即执行（DSH 运行中仍不会写日志）',
    },
  }, ['ids']),
}
