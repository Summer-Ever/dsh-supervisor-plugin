// 独立测试：子代理提示词必须包含「汇报后立即结束」的硬性要求，且原有契约条目保持不变。
// 纯函数测试，不读写任何状态目录。
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildChildPrompt } from '../src/dispatch.mjs'

const TASK = '把汇报后立即结束写进子代理提示词。'
const prompt = buildChildPrompt(TASK)

test('提示词包含「完成 supervisor_report 后立即结束本轮」的硬性要求', () => {
  assert.ok(
    prompt.includes('完成 supervisor_report 后立即结束本轮'),
    '缺少「完成 supervisor_report 后立即结束本轮」',
  )
  assert.ok(prompt.includes('不要再输出任何总结、复述或补充说明'), '缺少禁止继续输出的片段')
  assert.ok(prompt.includes('除 supervisor_report 外不要再调用其他工具'), '缺少禁止再调用其他工具的片段')
})

test('新增要求紧跟在「立即调用 supervisor_report 汇报」条目之后', () => {
  const reportIdx = prompt.indexOf('立即调用 supervisor_report 汇报')
  const stopIdx = prompt.indexOf('完成 supervisor_report 后立即结束本轮')
  assert.ok(reportIdx >= 0, '缺少原有「立即调用 supervisor_report 汇报」条目')
  assert.ok(stopIdx > reportIdx, '新增要求必须位于汇报条目之后')
})

test('原有契约条目仍然存在', () => {
  assert.ok(prompt.includes('<supervisor-task>'), '缺少 <supervisor-task> 起始标签')
  assert.ok(prompt.includes('</supervisor-task>'), '缺少 </supervisor-task> 结束标签')
  assert.ok(prompt.includes(TASK), '缺少任务正文')
  assert.ok(prompt.includes('## 子代理汇报契约'), '缺少「## 子代理汇报契约」标题')
  assert.ok(prompt.includes('1. 开始前确认目标、输入与验收标准；不要调用 supervisor_dispatch 再向下派发。'), '缺少原有第 1 条')
  assert.ok(
    prompt.includes(
      '2. 完成、失败、受阻或需要授权时，立即调用 supervisor_report 汇报（outcome = running / resumed / stalled / done / blocked / need-approval），不要等轮末。',
    ),
    '缺少原有第 2 条',
  )
  assert.ok(prompt.includes('3. 汇报与最终答复都要给出结论、实际改动/命令与验证证据，并明确未验证项。'), '缺少原有第 3 条')
})
