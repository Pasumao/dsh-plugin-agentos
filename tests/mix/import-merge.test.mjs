/**
 * import-merge.test.mjs — v0.20.1 D1(B)/C-4 合并语义回归 + AG-6 实况形状锁定。
 *
 * 背景（2026-11-01 核验 D1(B)）：mix-import 以「执行动作的宿主」的 provider 目录
 * 快照整表覆写共享 store——目录视图缺模型/baseUrl 时（headless 视角 / 内建占位
 * provider），手填上游被静默抹成 models:[]/baseUrl:null，autoModel 残留指向空表
 * → 下一 turn MIX_NO_MODEL 连锁故障。修复：mergeMixImport 按 provider 粒度
 * 逐字段 diff，目录缺席字段保留旧值（决策字段规格不变）。
 *
 * AG-6（2026-11-08 审计）：本文件旧版用「条目自带 models/getModels/baseUrl」的
 * 合成形状喂假目录——该形状在任何 dsh-llm 版本都不成立（listProviders 实况只回
 * {id,name}），把错误假设锁死。现按实况重构 mock：目录条目 = {id,name}，模型
 * 目录由 enrich()（镜像 src/index.ts 生产路径）经 llm.listModels(provider) 注入，
 * baseUrl 形态实况恒缺席（merge 保留旧值语义不变）。
 *
 * 用例：
 *   1  目录空视图（listModels 返回 []）→ 手填 baseUrl/models 保留（核心回归）
 *   2  目录有值（listModels 返回新表）→ models 刷新（0.20.0 既定语义）
 *   3  决策字段三件套 enabled/concurrency/autoModel 恒保留
 *   4  目录消失的 provider 清退（retired 名单）；agentos-mix 自身 id 跳过
 *   5  LlmModelInfo 实况形状（{provider,id,name,description?}）消毒照旧
 *
 * 运行：npm run build 后 `node --test tests/mix/import-merge.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeMixImport, sanitizeUpstream } from '../../dist/mix/store.js'

/** 实况目录条目（dsh-llm listProviders 实况只回 {id,name}——AG-6 实证）。 */
const dir = (id, { name } = {}) => {
  const e = { id }
  if (name !== undefined) e.name = name
  return e
}

/**
 * 镜像 src/index.ts mixImport 的生产富化路径：listProviders 条目 ×
 * llm.listModels(provider) → mergeMixImport 消费形态。listModels 假件以
 * Map<provider, models[]> 表达（返回数组原样透传；生产侧失败按 [] 合并）。
 */
function enrich(list, modelsByProvider = new Map()) {
  return Promise.all(list.map(async (raw) => {
    if (raw === null || typeof raw !== 'object') return raw
    const e = /** @type {Record<string, unknown>} */ (raw)
    if (typeof e['id'] !== 'string' || e['id'] === '') return raw
    if (!modelsByProvider.has(e['id'])) return e
    return { ...e, models: modelsByProvider.get(e['id']) }
  }))
}

test('D1(B) ①: 目录空视图（listModels 空）不抹手填上游（baseUrl/models 保留——核心回归）', async () => {
  const prev = sanitizeUpstream({
    provider: 'mock-glm', displayName: 'Mock GLM',
    baseUrl: 'http://127.0.0.1:9377/v1',
    models: [{ id: 'mock-a' }, { id: 'mock-b' }],
    autoModel: 'mock-a', concurrency: 4, enabled: true,
  }).entry
  // 执行宿主目录视图：同 id provider 但 listModels 返回 []（headless 视角形态；
  // name 缺席 = 目录视图无显示名——同样保留旧值）。实况条目无 baseUrl 字段。
  const enriched = await enrich([dir('mock-glm')], new Map([['mock-glm', []]]))
  const { imported, entries, retired } = mergeMixImport(enriched, new Map([['mock-glm', prev]]))
  assert.equal(imported, 1)
  assert.equal(retired.length, 0)
  const u = entries.get('mock-glm')
  assert.equal(u.baseUrl, 'http://127.0.0.1:9377/v1', '手填 baseUrl 不被目录缺席抹掉')
  assert.deepEqual(u.models.map((m) => m.id), ['mock-a', 'mock-b'], '手填 models 不被目录空表抹掉')
  assert.equal(u.displayName, 'Mock GLM', '目录 name 缺席 → 保留旧值')
  assert.equal(u.autoModel, 'mock-a', 'autoModel 保留（决策字段）')
})

test('D1(B) ②: 目录有值（listModels 新表）→ models 刷新（0.20.0 既定语义）', async () => {
  const prev = sanitizeUpstream({
    provider: 'glm', baseUrl: 'https://old.example/v1',
    models: [{ id: 'old-model' }], autoModel: 'old-model', concurrency: 2, enabled: false,
  }).entry
  const enriched = await enrich(
    [dir('glm', { name: 'GLM' })],
    new Map([['glm', [{ provider: 'glm', id: 'glm-4' }, { provider: 'glm', id: 'glm-4-flash' }]]]),
  )
  const { entries } = mergeMixImport(enriched, new Map([['glm', prev]]))
  const u = entries.get('glm')
  assert.deepEqual(u.models.map((m) => m.id), ['glm-4', 'glm-4-flash'], 'listModels 新表刷新模型目录')
  assert.equal(u.displayName, 'GLM')
  assert.equal(u.baseUrl, 'https://old.example/v1', '实况条目无 baseUrl → 保留旧值')
  assert.equal(u.autoModel, 'old-model', '决策字段仍保留（哪怕目录模型表已不含它——运行时解析报错属正常失败路径）')
  assert.equal(u.concurrency, 2)
  assert.equal(u.enabled, false)
})

test('D1(B) ③: 决策字段三件套恒保留；新 provider 缺省并发/启用', async () => {
  const prev = sanitizeUpstream({
    provider: 'p1', models: [{ id: 'm1' }], autoModel: 'm1', concurrency: 7, enabled: false,
  }).entry
  const enriched = await enrich(
    [dir('p1'), dir('p2')],
    new Map([['p1', [{ id: 'm1' }]], ['p2', [{ id: 'x' }]]]),
  )
  const { entries } = mergeMixImport(enriched, new Map([['p1', prev]]))
  assert.equal(entries.get('p1').concurrency, 7)
  assert.equal(entries.get('p1').enabled, false)
  assert.equal(entries.get('p2').concurrency, 4, '新 provider 缺省并发 = MIX_DEFAULT_CONCURRENCY')
  assert.equal(entries.get('p2').enabled, true)
})

test('D1(B) ④: 目录消失清退 + agentos-mix 自身跳过 + 非法元素忽略', async () => {
  const prev1 = sanitizeUpstream({ provider: 'gone', models: [{ id: 'm' }] }).entry
  const prev2 = sanitizeUpstream({ provider: 'stay', models: [{ id: 'm' }] }).entry
  const enriched = await enrich(
    [
      dir('stay', { name: 'Stay' }),
      'not-an-object', // 非对象元素忽略
      { id: '' }, // 空 id 忽略
      { id: 'agentos-mix' }, // 自身虚拟 provider 跳过（实况形态也不再带 models）
    ],
    new Map([['stay', [{ id: 'm' }]]]),
  )
  const { imported, entries, retired } = mergeMixImport(enriched, new Map([['gone', prev1], ['stay', prev2]]))
  assert.equal(imported, 1)
  assert.ok(!entries.has('gone'), '目录消失 = 清退')
  assert.ok(entries.has('stay'))
  assert.ok(!entries.has('agentos-mix'), '自身虚拟 provider 不入表')
  assert.deepEqual(retired, ['gone'])
})

test('AG-6 ⑤: LlmModelInfo 实况形状消毒（{provider,id,name,description?}；description 不混入 name）', async () => {
  const enriched = await enrich(
    [dir('p', { name: 'P' })],
    new Map([['p', [
      { provider: 'p', id: 'a', name: 'A', description: '旗舰' },
      { provider: 'p', id: '', name: '无id丢弃' }, // 空 id 丢弃
      'junk', // 非对象丢弃
      { provider: 'p', id: 'b' }, // name 缺席回退 id
    ]]]),
  )
  const { entries } = mergeMixImport(enriched, new Map())
  const models = entries.get('p').models
  assert.deepEqual(models.map((m) => m.id), ['a', 'b'])
  assert.equal(models[0].name, 'A')
  assert.equal(models[0].description, undefined, 'sanitizeModels 白名单外字段不透传')
  assert.equal(models[1].name, 'b')
})
