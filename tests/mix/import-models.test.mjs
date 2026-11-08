/**
 * import-models.test.mjs — AG-6 修复回归：mix 导入链改走 llm.listModels。
 *
 * 背景（审计 AG-6）：listProviders() 实况只有 {id,name}（dsh-llm lib/index.js
 * listProviders = adapters.map(({provider}) => ({...provider}))，注册时仅存
 * id/name）——旧导入直接拿它当目录、假设条目自带 models/getModels ⇒ 导入上游
 * models 恒 [] ⇒ 选择器只剩 auto 且 auto 恒抛 MIX_NO_MODEL（主链路静默断裂），
 * 面板 sources.models:0 是唯一征兆且导入回执 ok（静默失败）。修复：导入源逐
 * provider 现读 LlmRuntime.listModels(provider)（异步既有 API，pi-ai 实装）填充
 * 模型目录；「models 均空」时导入回执带响亮 warning + stderr。
 *
 * 用例：
 *   ① apply 全链：fake llm（实况形状）→ mix-import 动作 → 模型目录非空 +
 *     面板 sources.models 计数非零；listModels 全空 → 回执 warning。
 *   ② auto 可选到模型：导入产出的目录喂 createMixAdapter，auto 落点 = 首个模型
 *     （此前恒 MIX_NO_MODEL）。
 *
 * 运行：npm run build 后 `node --test tests/mix/import-models.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { apply } from '../../dist/index.js'
import { createMixAdapter } from '../../dist/mix/adapter.js'
import { MixScheduler } from '../../dist/mix/scheduler.js'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'

const RT = { LlmAdapter, LlmError }
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** 假宿主：webServer 捕获路由 + services 表（llm 形状 = dsh-llm 实况）。 */
function fakeHost({ providers, modelsByProvider, configurable = null }) {
  const cleanups = []
  const routes = new Map()
  const services = new Map()
  let regCalls = 0
  let released = 0
  const injected = []
  services.set('webServer', {
    register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
  })
  services.set('llm', {
    // 实况形状：listProviders 只回 {id,name}（无 baseUrl/models/getModels）。
    listProviders: () => providers.map(({ id, name }) => ({ id, name })),
    listModels: async (provider) => modelsByProvider.get(provider) ?? [],
    // AG-31：第二目录源（可配置 provider 注册表）——缺省缺席（旧宿主形态）。
    ...(configurable !== null ? { listConfigurableProviders: () => configurable } : {}),
    // AG-29/30：注册间谍——handle 即 disposer（released 计数），replace 空转。
    registerAdapter: () => {
      regCalls += 1
      const h = () => { released += 1 }
      h.replace = () => {}
      return h
    },
    stream: () => { throw new Error('not used in this test') },
  })
  return {
    cleanups,
    routes,
    services,
    regCalls: () => regCalls,
    released: () => released,
    injected,
    ctx: {
      effect(cb) { const r = cb(); if (typeof r === 'function') cleanups.push(r) },
      get: (name) => services.get(name),
      on: () => () => {},
      inject(deps, cb) { injected.push({ deps, cb }) },
    },
  }
}

function stubRes() {
  return {
    statusCode: null,
    headersSent: false,
    bodyText: '',
    setHeader() {},
    writeHead(status) { this.statusCode = status; this.headersSent = true; return this },
    end(body) { if (body !== undefined && body !== null) this.bodyText += body.toString() },
  }
}

function actionReq(body) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = '/agentos/tasks/action'
  req.headers = {}
  process.nextTick(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  return req
}

async function until(fn, { attempts = 60 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return true
    await delay(50)
  }
  return false
}

/** apply + 等就绪 + 读生成 token（网关落盘有先后——轮询等 token 文件出现）。 */
async function bootApply(host, dir) {
  apply(host.ctx, { port: 0, upstreams: {}, logDir: dir })
  await until(() => host.routes.has('/agentos/tasks/action') && host.routes.has('/agentos/status'))
  let token = ''
  for (let i = 0; i < 60 && token === ''; i++) {
    try { token = (await readFile(join(dir, 'gateway-token.txt'), 'utf8')).trim() } catch { /* 未落盘，重试 */ }
    if (token === '') await delay(50)
  }
  assert.ok(token !== '', '生成 token 已落盘')
  await delay(150) // started.then 回灌窗口（动作口 Bearer 闸生效）
  return token
}

async function actionOf(host, body, token) {
  const handler = host.routes.get('/agentos/tasks/action')
  const req = actionReq(body)
  req.headers = { authorization: `Bearer ${token}` } // 回灌后动作口 Bearer 闸（v0.20.1 C-1）
  const res = stubRes()
  await handler(req, res)
  return { status: res.statusCode, body: JSON.parse(res.bodyText) }
}

async function statusOf(host, token) {
  const handler = host.routes.get('/agentos/status')
  const res = stubRes()
  // P3-29：mix 拓扑段仅 full 档披露——带生成 token 作 Bearer（e14 D1 同口径）。
  // P3-10 method 闸：桩请求须带真实 method（非 GET/HEAD → 405）。
  await handler({ headers: token !== undefined ? { authorization: `Bearer ${token}` } : {}, method: 'GET' }, res)
  return JSON.parse(res.bodyText)
}

test('AG-6 ①: mix-import 经 llm.listModels 填充模型目录（面板 sources.models 非零）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-miximp-'))
  const host = fakeHost({
    providers: [{ id: 'glm', name: 'GLM' }, { id: 'pi', name: 'Pi' }],
    modelsByProvider: new Map([
      ['glm', [{ provider: 'glm', id: 'glm-4', name: 'GLM-4' }, { provider: 'glm', id: 'glm-4-flash', name: 'GLM-4-Flash' }]],
      // pi 的 listModels 返回空（目录缺席形态——旧值保留口径）。
      ['pi', []],
    ]),
  })
  try {
    const token = await bootApply(host, dir)
    const r = await actionOf(host, { action: 'mix-import', key: '' }, token)
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true, '导入成功')
    assert.equal(r.body.warning, undefined, 'glm 目录非空 → 无全空警告')
    const mix = (await statusOf(host, token)).gatewayConfig.mix
    const glm = mix.upstreams.find((u) => u.provider === 'glm')
    assert.ok(glm, 'glm 已入混合上游表')
    assert.deepEqual(glm.models.map((m) => m.id), ['glm-4', 'glm-4-flash'], 'listModels 目录进表')
    const src = mix.sources.find((s) => s.provider === 'glm')
    assert.equal(src.models, 2, '面板 sources.models 非零（旧实现恒 0 = 唯一征兆）')
    const srcPi = mix.sources.find((s) => s.provider === 'pi')
    assert.equal(srcPi.models, 0)
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('AG-6 ①b: listModels 全空 → 导入回执带响亮 warning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-miximp-'))
  const host = fakeHost({
    providers: [{ id: 'q', name: 'Q' }],
    modelsByProvider: new Map([['q', []]]),
  })
  try {
    const token = await bootApply(host, dir)
    const r = await actionOf(host, { action: 'mix-import', key: '' }, token)
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    assert.equal(typeof r.body.warning, 'string', '全空 → warning（不再静默 ok）')
    assert.ok(r.body.warning.includes('模型目录为空'))
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('AG-6 ②: 导入产出的目录喂 adapter，auto 可选到模型（此前恒 MIX_NO_MODEL）', async () => {
  // 模拟导入富化产出（mergeMixImport( enriched ) 的 entries 形态——见
  // import-merge.test.mjs ②：listModels 新表刷新 models）。
  const upstreams = new Map([
    ['glm', {
      provider: 'glm', displayName: 'GLM', baseUrl: null,
      models: [{ id: 'glm-4', name: 'GLM-4' }, { id: 'glm-4-flash', name: 'GLM-4-Flash' }],
      autoModel: null, concurrency: 4, enabled: true,
    }],
  ])
  const scheduler = new MixScheduler()
  for (const [p, u] of upstreams) scheduler.setLimit(p, u.concurrency)
  const calls = []
  const adapter = createMixAdapter({
    upstreams: () => upstreams,
    scheduler,
    llmStream: (o) => {
      calls.push(o)
      return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
    },
    stderr: () => {},
  }, RT)
  const chunks = []
  for await (const c of adapter.stream({ provider: 'agentos-mix', model: 'auto', messages: [{ role: 'user', content: 'q' }] })) {
    chunks.push(c)
  }
  assert.equal(chunks.length, 1)
  assert.equal(calls.length, 1, 'auto 落到委托')
  assert.equal(calls[0].provider, 'glm')
  assert.equal(calls[0].model, 'glm-4', 'autoModel null → 回退首个模型（不再 MIX_NO_MODEL）')
})

// ================= AG-31：清退交叉核对（瞬时缺席 ≠ 目录删除） =================

const prevMixFile = (entries) => JSON.stringify({ kind: 'agentos-mix', upstreams: entries }, null, 2) + '\n'

test('AG-31 ①: listProviders 瞬时空表 + 可配置目录在场 → 保留旧条目（决策字段不丢）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-ag31-'))
  const host = fakeHost({ providers: [], modelsByProvider: new Map(), configurable: [{ id: 'glm' }] })
  try {
    await writeFile(join(dir, 'agentos-mix.json'), prevMixFile({
      glm: { provider: 'glm', displayName: 'GLM', baseUrl: null, models: [{ id: 'glm-4', name: 'GLM-4' }], autoModel: 'glm-4', concurrency: 9, enabled: true },
    }), 'utf8')
    const token = await bootApply(host, dir)
    const r = await actionOf(host, { action: 'mix-import', key: '' }, token)
    assert.equal(r.status, 200)
    assert.equal(r.body.ok, true)
    const mix = (await statusOf(host, token)).gatewayConfig.mix
    const glm = mix.upstreams.find((u) => u.provider === 'glm')
    assert.ok(glm, '瞬时空表不清退（适配器重挂窗口）')
    assert.equal(glm.concurrency, 9, '用户决策字段 concurrency 保留')
    assert.equal(glm.autoModel, 'glm-4', '用户决策字段 autoModel 保留')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('AG-31 ②: 两个目录都查不到 → 真清退；listConfigurableProviders 缺席 + 空表 → 保守跳过清退', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-ag31-'))
  const host = fakeHost({ providers: [], modelsByProvider: new Map(), configurable: [] })
  try {
    await writeFile(join(dir, 'agentos-mix.json'), prevMixFile({
      gone: { provider: 'gone', displayName: 'G', baseUrl: null, models: [], autoModel: null, concurrency: 2, enabled: true },
    }), 'utf8')
    const token = await bootApply(host, dir)
    const r = await actionOf(host, { action: 'mix-import', key: '' }, token)
    assert.equal(r.body.ok, true)
    const mix = (await statusOf(host, token)).gatewayConfig.mix
    assert.ok(!mix.upstreams.some((u) => u.provider === 'gone'), '双目录都缺席 = 真删除，清退')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }

  const dir2 = await mkdtemp(join(tmpdir(), 'agentos-ag31-'))
  const host2 = fakeHost({ providers: [], modelsByProvider: new Map(), configurable: null })
  try {
    await writeFile(join(dir2, 'agentos-mix.json'), prevMixFile({
      stay: { provider: 'stay', displayName: 'S', baseUrl: null, models: [], autoModel: null, concurrency: 3, enabled: true },
    }), 'utf8')
    const token = await bootApply(host2, dir2)
    const r = await actionOf(host2, { action: 'mix-import', key: '' }, token)
    assert.equal(r.body.ok, true)
    const mix = (await statusOf(host2, token)).gatewayConfig.mix
    assert.ok(mix.upstreams.some((u) => u.provider === 'stay'), '旧宿主形态（无第二目录源）+ 空表 = 保守跳过清退')
    assert.equal(mix.upstreams.find((u) => u.provider === 'stay')?.concurrency, 3)
  } finally {
    for (const off of host2.cleanups) await off().catch(() => {})
    await rm(dir2, { recursive: true, force: true })
  }
})

// ================= AG-29/30：注册绑定 llm 实例身份 + 卸载显式释放 =================

test('AG-29/30: 实例身份重挂 + 同实例幂等 + dispose 显式释放注册', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-reg-'))
  const host = fakeHost({ providers: [{ id: 'glm', name: 'GLM' }], modelsByProvider: new Map([['glm', []]]) })
  try {
    const token = await bootApply(host, dir)
    assert.equal(host.regCalls(), 1, 'apply 时注册恰一次')
    // cordis inject「服务变化即重跑回调」：同实例重跑 = 幂等（不再注册）
    for (const { deps, cb } of host.injected) {
      if (deps[0] === 'llm') cb(host.services.get('llm'))
    }
    assert.equal(host.regCalls(), 1, 'AG-29：同一 llm 实例不重注册（一次性标志的病不再犯）')
    // llm 服务重建（新实例）→ 重挂新注册
    host.services.set('llm', {
      ...host.services.get('llm'),
      listProviders: () => [{ id: 'glm', name: 'GLM' }],
    })
    for (const { deps, cb } of host.injected) {
      if (deps[0] === 'llm') cb(host.services.get('llm'))
    }
    await new Promise((r) => setTimeout(r, 80)) // 注册链含动态 import，让微任务落地
    assert.equal(host.regCalls(), 2, 'AG-29：实例变更后重挂（旧标志不再挡新服务）')
    // AG-30：插件卸载 → mixFace.release 显式释放（注册 effect 挂 llm 服务 ctx，
    // 不随本插件卸载——不释放则旧闭包跨重载继续接单）
    for (const off of host.cleanups) await off().catch(() => {})
    assert.equal(host.released(), 1, 'dispose 显式释放注册')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
