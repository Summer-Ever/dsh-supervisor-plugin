// 回归测试：list_agents/jin_list_agents 恒空的根因机制与最小修复（Jin-Ultra agent-bridge children 视图）。
// 证据文档：docs/DIAGNOSIS-list-agents-empty.md。宿主/Jin 源码只做契约断言与表达式级执行，不改宿主。
// 修复（2026-12-12，主管授权）：agent-bridge.js children 视图改用宿主真实存在的 listDescendants + parentId 过滤。
// 运行：Electron-as-node（ELECTRON_RUN_AS_NODE=1）--test 本文件；普通 node 读不到 app.asar 时宿主契约断言自动 skip。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 宿主安装根：默认占位（分发包不含本机路径）；需要契约断言时用 DSH_ASAR_ROOT 指向本机 app.asar 目录。
const HOST_ASAR_ROOT = process.env.DSH_ASAR_ROOT || '<dsh-app>\\app.asar'
const HOST_SUBAGENT_SRC = path.join(HOST_ASAR_ROOT, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-subagent', 'src', 'index.ts')
const HOST_LIST_AGENTS_SRC = path.join(HOST_ASAR_ROOT, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control', 'src', 'list-agents.ts')
const JIN_BRIDGE = path.join(os.homedir(), '.dsh', 'plugins', 'Jin-Ultra', 'lib', 'agent-bridge.js')

function readOrNull (path) {
  try { return readFileSync(path, 'utf8') } catch { return null }
}

test('宿主 SubagentService 方法面：有 listDescendants、无 listChildren（根因缺口）', (t) => {
  const src = readOrNull(HOST_SUBAGENT_SRC)
  if (src === null) return t.skip('宿主源码不可读（需 Electron-as-node 读 app.asar）')
  assert.match(src, /listDescendants\s*\(/, '宿主应有 listDescendants')
  assert.doesNotMatch(src, /listChildren/, '宿主服务面不应出现 listChildren；若宿主补上该方法，此断言提醒更新诊断结论')
})

test('宿主原生 list_agents 永远至少返回 root 行（判别式：返回 [] 必非宿主实现）', (t) => {
  const src = readOrNull(HOST_LIST_AGENTS_SRC)
  if (src === null) return t.skip('宿主源码不可读')
  assert.match(src, /ROOT_AGENT_NAME/, '原生实现应包含 root 行逻辑')
})

test('Jin 桥接修复契约：children 视图用 listDescendants+parentId 过滤，不再调用 listChildren；:166 路由未改', (t) => {
  const src = readOrNull(JIN_BRIDGE)
  if (src === null) return t.skip('Jin-Ultra 插件源码不可读')
  assert.match(src, /const listed = await sub\?\.listDescendants\?\.\(exec\.agent\.id, exec\.signal\) \?\? \[\];/, 'children/descendants 都应走宿主真实存在的 listDescendants')
  assert.match(src, /const children = descendants \? listed : listed\.filter\(\(entry\) => entry\.parentId === exec\.agent\.id\);/, 'children 视图应按 parentId 过滤直接子代')
  assert.doesNotMatch(src, /sub\?\.listChildren/, '修复后桥接不应再调用宿主不存在的 sub?.listChildren（注释提及不算）')
  assert.match(src, /original !== 'list_agents'/, ':166 路由判定本次不改，应保持原样')
})

// 从真实桥接源码提取修复后的两行表达式并执行（非手写同构副本），对宿主真实方法面 stub 验证。
function extractPatchedExpression (src) {
  const match = src.match(/const listed = await sub\?\.listDescendants[\s\S]*?const children = descendants \? listed : listed\.filter\(\(entry\) => entry\.parentId === exec\.agent\.id\);/)
  assert.ok(match, '桥接源码中应能找到修复后的 children 视图表达式')
  // eslint-disable-next-line no-new-func -- 受控测试：仅执行从本仓库桥接源码提取的两行
  return new Function('sub', 'exec', 'descendants', `return (async () => { ${match[0]}\n return children })()`)
}

// 宿主真实方法面：仅 listDescendants；行形状按 dsh-subagent/src/list-children.ts:17-24（parentId/depth）。
const hostSurfaceStub = {
  async listDescendants (agentId) {
    if (agentId === 'supervisor') {
      return [
        { id: 'child-a', kind: 'child', mode: 'continuable', label: 'a', parentId: 'supervisor', depth: 1 },
        { id: 'grandchild', kind: 'child', mode: 'continuable', label: 'g', parentId: 'child-a', depth: 2 },
        { id: 'child-b', kind: 'child', mode: 'continuable', label: 'b', parentId: 'supervisor', depth: 1 },
        { id: 'child-c', kind: 'diagnostic', reason: 'unavailable', parentId: 'supervisor', depth: 1 }
      ]
    }
    if (agentId === 'child-a') {
      return [{ id: 'grandchild', kind: 'child', mode: 'continuable', label: 'g', parentId: 'child-a', depth: 1 }]
    }
    return []
  }
}

test('修复后：主管 children 视图能看到派发子代理（含诊断行），孙代理不混入', async (t) => {
  const src = readOrNull(JIN_BRIDGE)
  if (src === null) return t.skip('Jin-Ultra 插件源码不可读')
  const run = extractPatchedExpression(src)
  const rows = await run(hostSurfaceStub, { agent: { id: 'supervisor' } }, false)
  assert.deepEqual(rows.map(r => r.id), ['child-a', 'child-b', 'child-c'], 'children＝parentId===调用者，保持 catalog 顺序')
})

test('修复后：叶子子代理 children 为空；有后代的中间节点只列直接子代', async (t) => {
  const src = readOrNull(JIN_BRIDGE)
  if (src === null) return t.skip('Jin-Ultra 插件源码不可读')
  const run = extractPatchedExpression(src)
  assert.deepEqual(await run(hostSurfaceStub, { agent: { id: 'grandchild' } }, false), [])
  const middle = await run(hostSurfaceStub, { agent: { id: 'child-a' } }, false)
  assert.deepEqual(middle.map(r => r.id), ['grandchild'])
})

test('修复后：descendants 分支不回归（全量、不过滤）；服务缺失仍兜底 []', async (t) => {
  const src = readOrNull(JIN_BRIDGE)
  if (src === null) return t.skip('Jin-Ultra 插件源码不可读')
  const run = extractPatchedExpression(src)
  const all = await run(hostSurfaceStub, { agent: { id: 'supervisor' } }, true)
  assert.deepEqual(all.map(r => r.id), ['child-a', 'grandchild', 'child-b', 'child-c'], 'descendants 保持递归全量')
  assert.deepEqual(await run(hostSurfaceStub, { agent: { id: 'grandchild' } }, true), [])
  assert.deepEqual(await run(undefined, { agent: { id: 'supervisor' } }, false), [], 'sub 缺失兜底 []')
  assert.deepEqual(await run({}, { agent: { id: 'supervisor' } }, false), [], '方法缺失兜底 []')
})

test(':166 路由判定不回归 —— list_agents 仍路由到 jin_list_agents，teammate 原生形状保留', () => {
  // 与 agent-bridge.js:166-169 同构的判定（team roster 为空的 supervisor 场景）。
  function routed (original, args, nativeDefHasTarget, activeTeammate) {
    const target = args?.target ?? args?.agent_id
    const nativeRosterCall = original !== 'list_agents' && target && args?.target === target && args.agent_id === undefined &&
      nativeDefHasTarget && activeTeammate
    return !nativeRosterCall
  }
  assert.equal(routed('list_agents', {}, true, false), true, 'list_agents 无条件路由到 jin_list_agents（本次不改）')
  assert.equal(routed('send_message', { target: 'child-a' }, true, false), true, '非 teammate 目标走 subagent 桥（steering 可达路径）')
  assert.equal(routed('send_message', { target: 'mate' }, true, true), false, 'teammate 原生形状保留原生 Team 行为')
})
