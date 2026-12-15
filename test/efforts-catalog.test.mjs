// 只测 catalog() 的档位来源（src/routes.mjs:119-143）。
// 不 import src/routes.mjs（会连带加载 store.mjs，触碰真实 ~/.dsh 数据），
// 改为从源码里抽取 catalog 函数体，在 vm 中用假 llm 驱动真实实现代码。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const routes = readFileSync(new URL('../src/routes.mjs', import.meta.url), 'utf8')
const start = routes.indexOf('async function catalog(ctx,agent,only) {')
assert.ok(start > 0, '必须能在 src/routes.mjs 中定位到 catalog')
const end = routes.indexOf('\n}', start)
assert.ok(end > start, '必须能定位到 catalog 函数结尾')
const src = routes.slice(start, end + 2)

const sandbox = {
  fallbackModels: () => [],
  service: (_ctx, _agent, name) => (name === 'llm' ? sandbox.__llm : null),
  recordIssue: () => {},
  modelKey: (provider, model) => `${provider}\0${model}`,
}
vm.runInNewContext(`${src}\n;globalThis.catalog=catalog`, sandbox)
const catalog = sandbox.catalog
assert.equal(typeof catalog, 'function')

const agent = { session: { id: 'test-session' } }

function makeLlm(providers, models, resolve) {
  return {
    listProviders: () => providers,
    listModels: async (providerId) => models[providerId] ?? [],
    resolveModelInfo: resolve,
  }
}

async function run(llm) {
  sandbox.__llm = llm
  const out = await catalog({}, agent, null)
  // catalog 在 vm 上下文里执行，返回的是跨 realm 对象，deepStrictEqual 会因原型不同而失败；
  // 统一转成当前 realm 的普通结构再断言。
  return { ...out, models: JSON.parse(JSON.stringify(out.models)), listErrors: JSON.parse(JSON.stringify(out.listErrors)) }
}

test('正常：efforts 取自 resolveModelInfo 的 reasoning.efforts[].id，provider/model/child 不变', async () => {
  const llm = makeLlm(
    [{ id: 'p1' }],
    { p1: [{ id: 'm1' }, { id: 'm2' }] },
    async (_provider, model) =>
      model === 'm1'
        ? { id: 'm1', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'max', name: '最高' }] } }
        : { id: 'm2', reasoning: { efforts: [{ id: 'high', name: '高' }] } },
  )
  const out = await run(llm)
  assert.deepEqual(out.models, [
    { provider: 'p1', model: 'm1', efforts: ['low', 'max'], child: true },
    { provider: 'p1', model: 'm2', efforts: ['high'], child: true },
  ])
  assert.deepEqual(out.listErrors, [])
})

test('兜底：单个模型 resolveModelInfo 抛错 → 该模型 efforts 为 []，同 provider 其他模型不受影响', async () => {
  const llm = makeLlm(
    [{ id: 'p1' }],
    { p1: [{ id: 'bad' }, { id: 'good' }] },
    async (_provider, model) => {
      if (model === 'bad') throw new Error('boom')
      return { id: 'good', reasoning: { efforts: [{ id: 'high', name: '高' }] } }
    },
  )
  const out = await run(llm)
  assert.deepEqual(out.models, [
    { provider: 'p1', model: 'bad', efforts: [], child: true },
    { provider: 'p1', model: 'good', efforts: ['high'], child: true },
  ])
  assert.deepEqual(out.listErrors, [])
})

test('兜底：null / 缺 reasoning / 缺 efforts / efforts 非数组 → efforts 为 [] 且不抛错', async () => {
  const cases = [
    ['null', null],
    ['无 reasoning', { id: 'x' }],
    ['reasoning 无 efforts', { id: 'x', reasoning: {} }],
    ['efforts 非数组', { id: 'x', reasoning: { efforts: 'high' } }],
  ]
  for (const [label, info] of cases) {
    const llm = makeLlm([{ id: 'p1' }], { p1: [{ id: 'x' }] }, async () => info)
    const out = await run(llm)
    assert.deepEqual(out.models, [{ provider: 'p1', model: 'x', efforts: [], child: true }], label)
    assert.deepEqual(out.listErrors, [], label)
  }
})

test('兜底：llm 上没有 resolveModelInfo → efforts 为 [] 且不抛错', async () => {
  const llm = {
    listProviders: () => [{ id: 'p1' }],
    listModels: async () => [{ id: 'm1' }],
  }
  const out = await run(llm)
  assert.deepEqual(out.models, [{ provider: 'p1', model: 'm1', efforts: [], child: true }])
  assert.deepEqual(out.listErrors, [])
})

test('宿主结构：efforts 元素是带 id 的对象（dsh-llm lib/index.js normalizeModelInfo）', async () => {
  // 宿主 normalizeModelInfo 校验 typeof effort.id === 'string' 并返回 { id, name, description? }，
  // 因此实现里的 e.id 与宿主结构一致；此处只锁定该契约。
  const llm = makeLlm(
    [{ id: 'p1' }],
    { p1: [{ id: 'm1' }] },
    async () => ({ id: 'm1', reasoning: { efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }], defaultEffort: 'high' } }),
  )
  const out = await run(llm)
  assert.deepEqual(out.models[0].efforts, ['off', 'high'])
  assert.ok(out.models[0].efforts.every((e) => typeof e === 'string'))
})
