/**
 * import-merge.test.mjs — v0.20.1 D1(B)/C-4 修复回归：mix-import 合并保留旧值。
 *
 * 背景（2026-11-01 核验 D1(B)）：mix-import 以「执行动作的宿主」的 provider 目录
 * 快照整表覆写共享 store——目录视图缺模型/baseUrl 时（headless 视角 / 内建占位
 * provider），手填上游被静默抹成 models:[]/baseUrl:null，autoModel 残留指向空表
 * → 下一 turn MIX_NO_MODEL 连锁故障。修复：mergeMixImport 按 provider 粒度
 * 逐字段 diff，目录缺席字段保留旧值（决策字段规格不变）。
 *
 * 用例：
 *   1  目录空视图（baseUrl:null / models:[]）→ 手填 baseUrl/models 保留（核心回归）
 *   2  目录有值 → 刷新（displayName/baseUrl/models 整体替换，0.20.0 既定语义）
 *   3  决策字段三件套 enabled/concurrency/autoModel 恒保留
 *   4  目录消失的 provider 清退（retired 名单）；agentos-mix 自身 id 跳过
 *   5  getModels 形态与非法元素消毒照旧
 *
 * 运行：npm run build 后 `node --test tests/mix/`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeMixImport, sanitizeUpstream } from '../../dist/mix/store.js'

/** 目录条目便捷构造（getModels 形态用 fn 传函数）。 */
const dir = (id, { name, baseUrl, models, getModels } = {}) => {
  const e = { id }
  if (name !== undefined) e.name = name
  if (baseUrl !== undefined) e.baseUrl = baseUrl
  if (models !== undefined) e.models = models
  if (getModels !== undefined) e.getModels = getModels
  return e
}

test('D1(B) ①: 目录空视图不抹手填上游（baseUrl/models 保留——核心回归）', () => {
  const prev = sanitizeUpstream({
    provider: 'mock-glm', displayName: 'Mock GLM',
    baseUrl: 'http://127.0.0.1:9377/v1',
    models: [{ id: 'mock-a' }, { id: 'mock-b' }],
    autoModel: 'mock-a', concurrency: 4, enabled: true,
  }).entry
  // 执行宿主目录视图：同 id provider 但 baseUrl:null / models:[]（D1 实测形态；
  // name 缺席 = 目录视图无显示名——同样保留旧值）
  const { imported, entries, retired } = mergeMixImport(
    [dir('mock-glm', { baseUrl: null, models: [] })],
    new Map([['mock-glm', prev]]),
  )
  assert.equal(imported, 1)
  assert.equal(retired.length, 0)
  const u = entries.get('mock-glm')
  assert.equal(u.baseUrl, 'http://127.0.0.1:9377/v1', '手填 baseUrl 不被目录 null 抹掉')
  assert.deepEqual(u.models.map((m) => m.id), ['mock-a', 'mock-b'], '手填 models 不被目录空表抹掉')
  assert.equal(u.displayName, 'Mock GLM', '目录 name 缺席 → 保留旧值')
  assert.equal(u.autoModel, 'mock-a', 'autoModel 保留（决策字段）')
})

test('D1(B) ②: 目录有值 → 刷新（新模型表/新 baseUrl 生效）', () => {
  const prev = sanitizeUpstream({
    provider: 'glm', baseUrl: 'https://old.example/v1',
    models: [{ id: 'old-model' }], autoModel: 'old-model', concurrency: 2, enabled: false,
  }).entry
  const { entries } = mergeMixImport(
    [dir('glm', { name: 'GLM', baseUrl: 'https://new.example/v1', models: [{ id: 'glm-4' }, { id: 'glm-4-flash' }] })],
    new Map([['glm', prev]]),
  )
  const u = entries.get('glm')
  assert.equal(u.baseUrl, 'https://new.example/v1')
  assert.deepEqual(u.models.map((m) => m.id), ['glm-4', 'glm-4-flash'])
  assert.equal(u.displayName, 'GLM')
  assert.equal(u.autoModel, 'old-model', '决策字段仍保留（哪怕目录模型表已不含它——运行时解析报错属正常失败路径）')
  assert.equal(u.concurrency, 2)
  assert.equal(u.enabled, false)
})

test('D1(B) ③: 决策字段三件套恒保留；新 provider 缺省并发/启用', () => {
  const prev = sanitizeUpstream({
    provider: 'p1', models: [{ id: 'm1' }], autoModel: 'm1', concurrency: 7, enabled: false,
  }).entry
  const { entries } = mergeMixImport(
    [dir('p1', { models: [{ id: 'm1' }] }), dir('p2', { models: [{ id: 'x' }] })],
    new Map([['p1', prev]]),
  )
  assert.equal(entries.get('p1').concurrency, 7)
  assert.equal(entries.get('p1').enabled, false)
  assert.equal(entries.get('p2').concurrency, 4, '新 provider 缺省并发 = MIX_DEFAULT_CONCURRENCY')
  assert.equal(entries.get('p2').enabled, true)
})

test('D1(B) ④: 目录消失清退 + agentos-mix 自身跳过 + 非法元素忽略', () => {
  const prev1 = sanitizeUpstream({ provider: 'gone', models: [{ id: 'm' }] }).entry
  const prev2 = sanitizeUpstream({ provider: 'stay', models: [{ id: 'm' }] }).entry
  const { imported, entries, retired } = mergeMixImport(
    [
      dir('stay', { models: [{ id: 'm' }] }),
      'not-an-object', // 非对象元素忽略
      { id: '', models: [] }, // 空 id 忽略
      { id: 'agentos-mix', models: [{ id: 'self' }] }, // 自身虚拟 provider 跳过
    ],
    new Map([['gone', prev1], ['stay', prev2]]),
  )
  assert.equal(imported, 1)
  assert.ok(!entries.has('gone'), '目录消失 = 清退')
  assert.ok(entries.has('stay'))
  assert.ok(!entries.has('agentos-mix'), '自身虚拟 provider 不入表')
  assert.deepEqual(retired, ['gone'])
})

test('D1(B) ⑤: getModels 形态 + 非法模型元素消毒照旧', () => {
  const { entries } = mergeMixImport(
    [dir('p', { getModels: () => [{ id: 'a', name: 'A' }, 'junk', { id: '' }, { id: 'b', contextWindow: 128000 }] })],
    new Map(),
  )
  const models = entries.get('p').models
  assert.deepEqual(models.map((m) => m.id), ['a', 'b'])
  assert.equal(models[0].name, 'A')
  assert.equal(models[1].contextWindow, 128000)
})
