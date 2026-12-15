// 汇报协议：所有经 supervisor_dispatch / supervisor_dispatch_batch 派发的子任务自动追加。
// 全文见 docs/REPORT-PROTOCOL.md；此处只保留精简版（用户指定文本，不要扩写）。
export const REPORT_PROTOCOL_MARKER = '【汇报协议】'

export const REPORT_PROTOCOL = [
  '结论先行；只报有价值信息，不写流水账、不自我评价、不列思考过程。',
  '固定结构（按需删节，不硬凑）：',
  '1) 结论/进展：一句话。',
  '2) 已完成：清单。',
  '3) 模块状态：表格「模块 | 完成/进行中/阻塞/失败 | 简短说明」。',
  '4) 验证结果：只写实际执行过的命令与数字；未执行的不得写“通过”。',
  '5) 问题与风险：无则写“无”。',
  '6) 下一步：最多 3 项。',
  '7) 需要人工决策：仅当真要授权/选择时出现。',
  '限制：默认 150–250 汉字；单条不超过两句；禁止“重大突破/圆满完成”类措辞；不确定必须标注“待验证”；失败、阻塞、风险主动报。',
  '分级：日常简短汇报；阶段完成用完整格式；异常先报影响与方案。',
].join('\n')

/** 在任务末尾追加汇报协议；已包含标记时不重复追加（幂等）。 */
export function appendReportProtocol(task) {
  const text = String(task ?? '').trimEnd()
  if (!text) return text
  if (text.includes(REPORT_PROTOCOL_MARKER)) return text
  return `${text}\n\n---\n${REPORT_PROTOCOL_MARKER}\n${REPORT_PROTOCOL}`
}
