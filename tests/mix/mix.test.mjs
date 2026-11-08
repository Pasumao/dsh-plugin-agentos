/**
 * tests/mix/mix.test.mjs — 混合通道（v0.20.0）单元验收。
 *
 * 覆盖：store 装载/保存/消毒往返；scheduler 信号量并发上限/等待/释放、setLimit
 * 记账（不泄漏 busy 名额）、dropProvider flush 等位者、绑定
 * TTL+禁用回退、auto 选源只落启用集合；adapter 目标解析（显式绑定/auto 绑定
 * 优先/auto 选源/禁用拒绝/自引用拒绝）与委托透传 + 统计 + finally 释放。
 * adapter 用真实 @deepseek-ai/dsh-llm 的 LlmAdapter/LlmError（依赖已在
 * devDependencies），llmStream 以假件注入（计数透传字段 + 产出 usage/finish）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMixState, saveMixState, sanitizeModels, mixOverridePath } from '../../dist/mix/store.js'
import { MIX_PROVIDER_ID, MIX_AUTO_MODEL_ID } from '../../dist/mix/store.js'
import { MixScheduler } from '../../dist/mix/scheduler.js'
import { createMixAdapter } from '../../dist/mix/adapter.js'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'

const RT = { LlmAdapter, LlmError }

// ---------- store ----------

test('mix store: 装载→保存→装载往返一致；损坏文件逐条 fail-open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-mix-'))
  try {
    const path = join(dir, 'agentos-mix.json')
    assert.equal(mixOverridePath(undefined), undefined)
    assert.equal(mixOverridePath('C:/x'), 'C:/x/agentos-mix.json')

    // 不存在 = 空表正常态
    const empty = loadMixState(path)
    assert.equal(empty.upstreams.size, 0)
    assert.deepEqual(empty.invalid, [])

    const ups = new Map([
      ['glm-main', {
        provider: 'glm-main', displayName: 'GLM', baseUrl: 'https://open.bigmodel.cn',
        models: [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000 }],
        autoModel: 'glm-5.3', concurrency: 4, enabled: true,
      }],
      ['qwen', {
        provider: 'qwen', displayName: 'Qwen', baseUrl: null,
        models: [], autoModel: null, concurrency: 2, enabled: false,
      }],
    ])
    await saveMixState(path, ups)
    const back = loadMixState(path)
    assert.equal(back.upstreams.size, 2)
    assert.equal(back.upstreams.get('glm-main').concurrency, 4)
    assert.equal(back.upstreams.get('glm-main').autoModel, 'glm-5.3')
    assert.equal(back.upstreams.get('qwen').enabled, false)
    assert.deepEqual(back.invalid, [])

    // 损坏条目：非法条目拒收、好条目照收（逐条 fail-open）
    await writeFile(path, JSON.stringify({
      kind: 'agentos-mix',
      upstreams: {
        bad: { provider: '' },
        good: { provider: 'good', concurrency: 'x' },
      },
    }), 'utf8')
    const mixed = loadMixState(path)
    assert.equal(mixed.upstreams.size, 1)
    assert.equal(mixed.upstreams.get('good').concurrency, 4) // 非法并发回默认
    assert.equal(mixed.invalid.length, 1)

    // 根损坏
    await writeFile(path, 'not-json{', 'utf8')
    const broken = loadMixState(path)
    assert.equal(broken.upstreams.size, 0)
    assert.equal(broken.invalid.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mix store: sanitizeModels 丢非对象/缺 id 条目，name 回退 id', () => {
  const out = sanitizeModels([{ id: 'a', name: 'A', contextWindow: 1 }, { name: 'no-id' }, 'junk', null, { id: 'b' }])
  assert.deepEqual(out, [
    { id: 'a', name: 'A', contextWindow: 1 },
    { id: 'b', name: 'b' },
  ])
})

// ---------- scheduler ----------

test('mix scheduler: 并发信号量上限/排队/释放', async () => {
  const s = new MixScheduler()
  s.setLimit('a', 2)
  await s.acquire('a')
  await s.acquire('a')
  let third = false
  const p = s.acquire('a').then(() => { third = true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(third, false, '第三个请求必须排队（limit=2）')
  assert.equal(s.snapshot().a.busy, 2)
  s.release('a')
  await p
  assert.equal(third, true, '释放后第三个请求获得名额')
  s.release('a')
  s.release('a')
  assert.equal(s.snapshot().a.busy, 0)
})

test('mix scheduler: setLimit 不泄漏 busy 名额；抬上限唤醒等位者并记账', async () => {
  const s = new MixScheduler()
  s.setLimit('a', 2)
  await s.acquire('a')
  await s.acquire('a')
  // 面板重存同 limit / mix-import 重放 setLimit（0.20.1 总校验 P1-1：此前借
  // pump 唤醒——pump 无等位者时 busy-1，每次调用漏一个名额，limit=2 跑出 4 在途）。
  s.setLimit('a', 2)
  assert.equal(s.snapshot().a.busy, 2, '重存同值不得减少 busy')
  let third = false
  const p3 = s.acquire('a').then(() => { third = true })
  let fourth = false
  const p4 = s.acquire('a').then(() => { fourth = true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(third, false, 'busy=2/limit=2 下新请求必须排队')
  assert.equal(fourth, false)
  // 抬高上限 → 等位者按新容量唤醒，busy 同步 +1（凭空多出的名额须记账）
  s.setLimit('a', 4)
  await Promise.all([p3, p4])
  assert.equal(third, true)
  assert.equal(fourth, true)
  assert.equal(s.snapshot().a.busy, 4, '唤醒的两个名额必须记账（busy=在途不变量）')
  s.release('a'); s.release('a'); s.release('a'); s.release('a')
  assert.equal(s.snapshot().a.busy, 0)
})

test('mix scheduler: dropProvider flush 等位者（拒绝而非永不 settle）；markDone 不复活幽灵统计', async () => {
  const s = new MixScheduler()
  s.setLimit('a', 1)
  await s.acquire('a')
  s.markStart('a')
  let err = null
  const queued = s.acquire('a').catch((e) => { err = e })
  await new Promise((r) => setTimeout(r, 20))
  s.dropProvider('a')
  await queued
  assert.ok(err instanceof Error, '排队中的请求必须以错误 settle（此前 slot 连 waiter 一起被删，永不 settle 挂死——总校验 P1-2）')
  assert.ok(String(err.message).includes('已被移除'), '拒绝信息须指明上游被移除')
  // 清退后在途请求完成：markDone 跳过，不复活幽灵统计条目
  s.markDone('a', true, 10, 5)
  assert.equal(s.snapshot()['a'], undefined, '清退上游不得复活统计条目')
})

test('mix scheduler: 绑定 TTL/禁用回退/LRU 上限；auto 选源只落启用集合', async () => {
  const s = new MixScheduler()
  s.bind('sess-1', 'glm-main')
  assert.equal(s.resolveBinding('sess-1', new Set(['glm-main', 'qwen'])), 'glm-main')
  // 绑定上游禁用 → null
  assert.equal(s.resolveBinding('sess-1', new Set(['qwen'])), null)
  // 无绑定的会话 → null
  assert.equal(s.resolveBinding('sess-2', new Set(['glm-main'])), null)
  // bound 计数
  assert.equal(s.boundCount('glm-main'), 1)

  // LRU 上限 512
  for (let i = 0; i < 600; i++) s.bind('s' + i, 'glm-main')
  assert.ok(s.boundCount('glm-main') <= 512)

  // dropProvider 清绑定与统计
  s.bind('sess-3', 'doomed')
  s.dropProvider('doomed')
  assert.equal(s.resolveBinding('sess-3', new Set(['doomed'])), null)

  // pickAuto 只在传入集合内
  const picked = s.pickAuto(['only'])
  assert.equal(picked, 'only')
  assert.equal(s.pickAuto([]), null)
})

// ---------- adapter ----------

function makeDeps(overrides = {}) {
  const upstreams = new Map([
    ['glm-main', {
      provider: 'glm-main', displayName: 'GLM', baseUrl: 'https://x',
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000 }, { id: 'glm-air', name: 'GLM-Air' }],
      autoModel: 'glm-5.3', concurrency: 2, enabled: true,
    }],
    ['qwen', {
      provider: 'qwen', displayName: 'Qwen', baseUrl: null,
      models: [{ id: 'qwen-max', name: 'Qwen-Max' }],
      autoModel: null, concurrency: 1, enabled: false,
    }],
  ])
  const scheduler = new MixScheduler()
  for (const [p, u] of upstreams) scheduler.setLimit(p, u.concurrency)
  const calls = []
  const stderrLines = []
  const deps = {
    upstreams: () => upstreams,
    scheduler,
    llmStream: (o) => {
      calls.push(o)
      return (async function* () {
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
    stderr: (l) => stderrLines.push(l),
    ...overrides,
  }
  return { deps, upstreams, scheduler, calls, stderrLines }
}

function collect(adapter, options) {
  return (async () => {
    const chunks = []
    for await (const c of adapter.stream(options)) chunks.push(c)
    return chunks
  })()
}

const BASE_OPTIONS = { provider: MIX_PROVIDER_ID, model: MIX_AUTO_MODEL_ID, messages: [{ role: 'user', content: 'q' }] }

test('mix adapter: auto → 选启用上游 + autoModel 落点 + usage 统计 + 名额归还', async () => {
  const { deps, upstreams, scheduler, calls } = makeDeps()
  const adapter = createMixAdapter(deps, RT)
  const chunks = await collect(adapter, { ...BASE_OPTIONS, sessionId: 'sess-auto' })
  assert.equal(chunks.length, 2)
  assert.equal(calls.length, 1)
  // qwen 禁用 → 只能落 glm-main；autoModel=glm-5.3
  assert.equal(calls[0].provider, 'glm-main')
  assert.equal(calls[0].model, 'glm-5.3')
  assert.equal(calls[0].sessionId, 'sess-auto')
  // 绑定已记（显式与 auto 都不动绑定；这里无绑定 → 无绑定记录）
  assert.equal(scheduler.boundCount('glm-main'), 0)
  const stats = scheduler.snapshot()['glm-main']
  assert.equal(stats.requests, 1)
  assert.equal(stats.ok, 1)
  assert.equal(stats.inputTokens, 10)
  assert.equal(stats.outputTokens, 5)
  assert.equal(stats.busy, 0, 'finally 必须归还名额')
  // 上游活表未被改动
  assert.equal(upstreams.get('qwen').enabled, false)
})

test('mix adapter: 显式 <route>/<model> → 绑定会话 + 真实模型透传；finish error 计 errors', async () => {
  const { deps, scheduler, calls } = makeDeps()
  const adapter = createMixAdapter(deps, RT)
  await collect(adapter, { ...BASE_OPTIONS, model: 'glm-main/glm-air', sessionId: 'sess-x' })
  assert.equal(calls[0].provider, 'glm-main')
  assert.equal(calls[0].model, 'glm-air')
  assert.equal(scheduler.boundCount('glm-main'), 1, '显式选择必须落绑定')
  // 绑定后 auto 优先走绑定上游（qwen 保持禁用；断言委托 provider）
  await collect(adapter, { ...BASE_OPTIONS, sessionId: 'sess-x' })
  assert.equal(calls[1].provider, 'glm-main')

  // finish error chunk → errors 计数
  const deps2 = makeDeps({
    llmStream: () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'X' } } } })(),
  })
  const adapter2 = createMixAdapter(deps2.deps, RT)
  await collect(adapter2, { ...BASE_OPTIONS })
  assert.equal(deps2.scheduler.snapshot()['glm-main'].errors, 1)
})

test('mix adapter: 委托抛错 → errors 计数且名额归还、错误原样上抛', async () => {
  const boom = new LlmError('mid-stream boom', 'BOOM')
  const { deps, scheduler } = makeDeps({
    llmStream: () => (async function* () { yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 0 } }; throw boom })(),
  })
  const adapter = createMixAdapter(deps, RT)
  await assert.rejects(collect(adapter, { ...BASE_OPTIONS }), (e) => e === boom)
  const stats = scheduler.snapshot()['glm-main']
  assert.equal(stats.errors, 1)
  assert.equal(stats.busy, 0)
})

test('mix adapter: 禁用上游显式请求 → MIX_TARGET_DISABLED；全禁用 auto → MIX_NO_UPSTREAM', async () => {
  const { deps, upstreams } = makeDeps()
  const adapter = createMixAdapter(deps, RT)
  await assert.rejects(
    collect(adapter, { ...BASE_OPTIONS, model: 'qwen/qwen-max' }),
    (e) => e instanceof LlmError && e.code === 'MIX_TARGET_DISABLED',
  )
  for (const u of upstreams.values()) u.enabled = false
  await assert.rejects(
    collect(adapter, { ...BASE_OPTIONS }),
    (e) => e instanceof LlmError && e.code === 'MIX_NO_UPSTREAM',
  )
})

test('mix adapter: 显式 <route>/<model> 未中任何上游 → MIX_NO_MODEL 响亮报错（不静默滑入 auto 换靶）', async () => {
  const { deps } = makeDeps()
  const adapter = createMixAdapter(deps, RT)
  // 用户钉死的模型已移除/改名：报错而非静默换上游执行（总校验 P3——换靶花钱且无感知；
  // 「绑定失效回退 auto」只覆盖 auto 路径的会话绑定，不覆盖显式选择）
  await assert.rejects(
    collect(adapter, { ...BASE_OPTIONS, model: 'gone-upstream/gone-model' }),
    (e) => e instanceof LlmError && e.code === 'MIX_NO_MODEL',
  )
  // auto 路径不受影响：无绑定 → 照常选源
  const chunks = await collect(adapter, { ...BASE_OPTIONS })
  assert.ok(chunks.length > 0)
})

test('mix adapter: listModels 动态（auto + 启用上游模型）；resolveModel 带元数据', async () => {
  const { deps, upstreams } = makeDeps()
  const adapter = createMixAdapter(deps, RT)
  const models = await adapter.listModels(MIX_PROVIDER_ID)
  assert.equal(models[0].id, MIX_AUTO_MODEL_ID)
  assert.equal(models.length, 3) // auto + glm-5.3 + glm-air（qwen 禁用不出现）
  assert.ok(models.some((m) => m.id === 'glm-main/glm-5.3'))
  assert.ok(!models.some((m) => m.id.startsWith('qwen/')))

  const resolved = await adapter.resolveModel(MIX_PROVIDER_ID, 'glm-main/glm-5.3')
  assert.equal(resolved.context.contextWindow, 1000000)
  assert.equal(resolved.name, 'GLM-5.3 · GLM')
  const autoResolved = await adapter.resolveModel(MIX_PROVIDER_ID, MIX_AUTO_MODEL_ID)
  assert.equal(autoResolved.context, undefined)

  // 禁用 qwen 后 listModels 立即不含它；启用后立即出现（活表）
  upstreams.get('qwen').enabled = true
  const models2 = await adapter.listModels(MIX_PROVIDER_ID)
  assert.ok(models2.some((m) => m.id === 'qwen/qwen-max'))
})

test('mix adapter: 外层零重试策略 + providerInfo 命名', () => {
  const { deps } = makeDeps()
  const adapter = createMixAdapter(deps, RT)
  const policy = adapter.providerRetryPolicy(MIX_PROVIDER_ID)
  assert.equal(policy.mode, 'normal')
  assert.equal(policy.maxRetries, 0)
  const info = adapter.providerInfo(MIX_PROVIDER_ID)
  assert.equal(info.id, MIX_PROVIDER_ID)
  assert.equal(info.name, 'AgentOS 混合通道')
})

// ================= P3-19：cache 字段计账 + aborted 独立桶 =================

test('P3-19 markDone：cacheRead/cacheWrite 累计 + aborted 不计 ok/errors；signal 中止不再计入 ok', async () => {
  const upstreams = new Map([
    ['glm-main', {
      provider: 'glm-main', displayName: 'GLM', baseUrl: 'https://x',
      models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
      autoModel: 'glm-5.3', concurrency: 2, enabled: true,
    }],
  ]);
  const scheduler = new MixScheduler();
  scheduler.setLimit('glm-main', 2);

  // 正常完成 + cache 字段（usage chunk 带 cacheReadTokens/cacheWriteTokens）
  {
    const adapter = createMixAdapter({
      upstreams: () => upstreams,
      scheduler,
      llmStream: () => (async function* () {
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 7 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })(),
      stderr: () => {},
    }, RT);
    await collect(adapter, { ...BASE_OPTIONS, sessionId: 'sess-c1' });
  }
  // 用户中止：signal aborted（生成器被 .return() 正常收尾的形态）——此前计入 ok
  {
    const ac = new AbortController();
    const adapter = createMixAdapter({
      upstreams: () => upstreams,
      scheduler,
      llmStream: () => (async function* () {
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } };
        ac.abort();
        yield { type: 'finish', reason: { kind: 'stop' } };
      })(),
      stderr: () => {},
    }, RT);
    try {
      for await (const c of adapter.stream({ ...BASE_OPTIONS, sessionId: 'sess-c2', signal: ac.signal })) void c;
    } catch { /* 中止形态可能是 throw，两种都合法 */ }
  }
  const s = scheduler.snapshot()['glm-main'];
  assert.equal(s.requests, 2);
  assert.equal(s.ok, 1, '只有正常完成计 ok');
  assert.equal(s.aborted, 1, 'P3-19：中止独立计（此前静默计入 ok）');
  assert.equal(s.errors, 0);
  assert.equal(s.cacheReadTokens, 100, 'P3-19：cacheRead 计账（计费输入三字段口径）');
  assert.equal(s.cacheWriteTokens, 7, 'P3-19：cacheWrite 计账');
  assert.equal(s.inputTokens, 13);
  assert.equal(s.outputTokens, 6);
});
