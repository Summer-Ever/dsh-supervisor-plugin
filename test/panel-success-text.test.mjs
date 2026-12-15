// 只测纯函数 panelReplyText（src/routes.mjs:289-294）。
// 不 import src/routes.mjs：它会连带加载 store.mjs，碰到真实 ~/.dsh 数据；
// 改为从源码里按函数签名抽取该函数体，在 vm 中执行真实实现代码。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const routes = readFileSync(new URL('../src/routes.mjs', import.meta.url), 'utf8')
const start = routes.indexOf('export function panelReplyText(')
assert.ok(start > 0, '必须能在 src/routes.mjs 中定位到 panelReplyText')
const end = routes.indexOf('\n}', start)
assert.ok(end > start, '必须能定位到 panelReplyText 函数结尾')
const src = routes.slice(start, end + 2).replace('export function ', 'function ')

const sandbox = {}
vm.runInNewContext(`${src}\n;globalThis.panelReplyText=panelReplyText`, sandbox)
const panelReplyText = sandbox.panelReplyText
assert.equal(typeof panelReplyText, 'function')

test('多行文本：只返回第一个非空行（去掉首尾空白）', () => {
  assert.equal(panelReplyText('已暂停 1 个子代理\n\n详情…'), '已暂停 1 个子代理')
  assert.equal(panelReplyText('  第一行  \n第二行'), '第一行')
  assert.ok(!panelReplyText('a\nb').includes('\n'))
})

test('前导空行：跳过空行取首个非空行', () => {
  assert.equal(panelReplyText('\n\n  已恢复派工  '), '已恢复派工')
})

test('超长单行：截断为前 59 个字符 + 「…」，总长恰为 60', () => {
  // 实现用 String.prototype.length / slice(0,59)，按 UTF-16 码元计数。
  const long = 'x'.repeat(61)
  const out = panelReplyText(long)
  assert.equal(out.length, 60)
  assert.ok(out.endsWith('…'))
  assert.equal(out, long.slice(0, 59) + '…')

  const cjk = '已'.repeat(80)
  const cjkOut = panelReplyText(cjk)
  assert.equal(cjkOut.length, 60)
  assert.equal(cjkOut, cjk.slice(0, 59) + '…')

  // 恰好 60 字符不截断
  const exact = 'y'.repeat(60)
  assert.equal(panelReplyText(exact), exact)
})

test('空值兜底：undefined / 空串 / 只有空白 → 非空单行（当前实现为「主管模式」）', () => {
  for (const input of [undefined, '', '   ', '\n\n  \n', null]) {
    const out = panelReplyText(input)
    assert.equal(typeof out, 'string')
    assert.ok(out.length > 0, JSON.stringify(input) + ' 兜底不得为空')
    assert.ok(!out.includes('\n'), JSON.stringify(input) + ' 兜底必须是单行')
    assert.equal(out.trim(), out, '兜底不得带首尾空白')
    assert.equal(out, '主管模式')
  }
})

test('单行普通文本（长度 ≤ 60）原样返回，不截断', () => {
  assert.equal(panelReplyText('主管配置已保存'), '主管配置已保存')
  assert.equal(panelReplyText('已暂停 1 个子代理'), '已暂停 1 个子代理')
  const s = 'a'.repeat(59)
  assert.equal(panelReplyText(s), s)
})
