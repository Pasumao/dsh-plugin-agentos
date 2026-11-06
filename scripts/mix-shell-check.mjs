#!/usr/bin/env node
/**
 * mix-shell-check.mjs — 混合通道（v0.20.0）宿主接入自检。
 * 复用 shell-check 的假宿主（cordis 4 代理形态 + 服务晚激活），额外提供假 llm
 * 服务（listProviders/registerAdapter/stream 假件），验证：
 *  M1 llm 在场 → apply 后 agentos-mix adapter 已注册（providerInfo 命名 + 零重试策略）;
 *  M2 status.gatewayConfig.mix 段形状（registered/sources/upstreams）;
 *  M3 mix-import 动作：假目录导入 → upstreams 出现 → 覆盖文件落盘；
 *  M4 mix-upstream-set：enabled/concurrency 热改 + 落盘 + 再次读回一致；
 *  M5 llm 晚挂 → ctx.inject 急挂注册成功（2026-10-21 真机时序同款）;
 *  M6 经 adapter.stream 委托假 llm.stream：auto 选启用上游 + 透传字段。
 */
import { request as httpRequest, createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { connect } from 'node:net'

const MOD_URL = new URL('../dist/index.js', import.meta.url).href
const mod = await import(MOD_URL)
const { LlmAdapter, LlmError } = await import('@deepseek-ai/dsh-llm')

let passed = 0
const check = (name, ok, detail = '') => {
  if (!ok) { console.error(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); process.exitCode = 1 } else { passed++; console.log(`  ✅ ${name}`) }
}

/** 假 llm 服务（目录 + 注册表 + 假流）。 */
function fakeLlm() {
  const adapters = new Map()
  const providers = [
    { id: 'zai-coding-cn', name: 'GLM', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', models: [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000 }, { id: 'glm-air', name: 'GLM-Air' }] },
    { id: 'local-qwen', name: 'Qwen', models: [{ id: 'qwen-max', name: 'Qwen-Max' }] },
  ]
  const calls = []
  return {
    listProviders: () => providers.map((p) => ({ ...p, models: [...p.models] })),
    registerAdapter: (routes, adapter) => {
      for (const r of routes) adapters.set(r, adapter)
      return { replace: (next) => { for (const r of next) adapters.set(r, adapter) } }
    },
    stream: (o) => { calls.push(o); return (async function* () { yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } }; yield { type: 'finish', reason: { kind: 'stop' } } })() },
    __adapters: adapters,
    __calls: calls,
  }
}

/** 与 shell-check 同款假宿主（cordis 4 代理 + 服务晚激活 provide）。 */
function fakeHost({ withLlm = false } = {}) {
  const cleanups = []
  const routes = new Map()
  const services = new Map([
    ['webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }],
  ])
  const deferred = []
  const base = {
    effect(cb) { const r = cb(); if (typeof r === 'function') cleanups.push(r); else if (r && typeof r.then === 'function') r.then((f) => { if (typeof f === 'function') cleanups.push(f) }) },
    get(name) { return services.get(name) },
    inject(deps, cb) { deferred.push([deps, cb]) },
  }
  const ctx = new Proxy(base, {
    get(target, prop) {
      if (Reflect.has(target, prop)) return target[prop]
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
  const provide = (svcName, svc) => {
    services.set(svcName, svc)
    for (let i = deferred.length - 1; i >= 0; i--) {
      if (deferred[i][0].every((d) => services.has(d))) { const [, cb] = deferred.splice(i, 1)[0]; cb() }
    }
  }
  return { cleanups, routes, ctx, provide, withLlm }
}

const freePort = async () => {
  const srv = createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

const httpJson = (port, path, method = 'GET', body = null) =>
  new Promise((resolve) => {
    const data = body === null ? null : Buffer.from(JSON.stringify(body))
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers: data !== null ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return null } })() }))
    })
    req.on('error', () => resolve({ status: 0, json: null }))
    if (data !== null) req.write(data)
    req.end()
  })

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms))

console.log('mix-shell-check（混合通道宿主接入）')

// ---- M1+M2：llm 在场 → 注册 + status 段 ----
const dir = await mkdtemp(join(tmpdir(), 'agentos-mix-shell-'))
const port = await freePort()
try {
  const host = fakeHost()
  const llm = fakeLlm()
  const origGet = host.ctx.get
  host.ctx.get = (name) => (name === 'llm' ? llm : origGet(name)) // apply 首探测 llm 即在场（webServer 走原 get）
  mod.apply(host.ctx, { port, logDir: dir, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })
  await tick(150) // 动态 import + 注册完成窗口
  check('M1a agentos-mix adapter 已注册', llm.__adapters.has('agentos-mix'))
  const info = llm.__adapters.get('agentos-mix')?.providerInfo('agentos-mix')
  check('M1b providerInfo 命名', info?.id === 'agentos-mix' && info?.name === 'AgentOS 混合通道', JSON.stringify(info))
  const policy = llm.__adapters.get('agentos-mix')?.providerRetryPolicy('agentos-mix')
  check('M1c 外层零重试策略', policy?.mode === 'normal' && policy?.maxRetries === 0)
  check('M1d 假 LlmAdapter 基类被 extends（instanceof）', llm.__adapters.get('agentos-mix') instanceof LlmAdapter)

  const st = await httpJson(port, '/__agentos/health')
  check('M2a 网关 primary 健康可达', st.status === 200)
  const status = await new Promise((resolve) => {
    const res = { headersSent: false, writeHead(s) { this.s = s }, end(b) { resolve({ s: this.s, j: JSON.parse(b) }) } }
    host.routes.get('/agentos/status').handler({}, res)
  })
  const mix = status.j?.gatewayConfig?.mix
  check('M2b status.mix 段在场', mix !== undefined && typeof mix === 'object')
  check('M2c registered=true + sources 目录', mix?.registered === true && Array.isArray(mix?.sources) && mix.sources.length === 2, JSON.stringify(mix?.sources))
  check('M2d 导入前 upstreams 空', Array.isArray(mix?.upstreams) && mix.upstreams.length === 0)

  // 动作请求走假 webServer 的 tasks 路由（handler 直调；真实部署挂在 dsh webServer）。
  // v0.20.1 C-1：生成态 admin token 回灌 taskmgr 三路由 ⇒ 动作调用须带 Bearer——
  // 与面板同通道经 status 的 subsystems.taskmgr.token 自举。
  let taskmgrToken = ''
  const callAction = (body) => new Promise((resolve) => {
    const buf = Buffer.from(JSON.stringify(body))
    const headers = taskmgrToken !== '' ? { authorization: `Bearer ${taskmgrToken}` } : {}
    const req = { method: 'POST', headers, on(e, cb) { if (e === 'data') cb(buf); if (e === 'end') cb() } }
    const res = { headersSent: false, writeHead(s) { this.s = s }, setHeader() { }, end(b) { resolve({ s: this.s, j: (() => { try { return JSON.parse(b) } catch { return null } })() }) } }
    host.routes.get('/agentos/tasks/action').handler(req, res)
  })

  // ---- M3：mix-import 动作（经 taskmgr action 路由）----
  // v0.20.1 C-1：先经 status 自举生成态回灌 token（startGateway 确认 primary 后
  // started.then 回灌 → status auth:true + token 字段；轮询 ≤5s 防启动竞态）。
  for (let i = 0; i < 50; i++) {
    const stTok = await new Promise((resolve) => {
      const res = { headersSent: false, writeHead(s) { this.s = s }, end(b) { resolve({ j: JSON.parse(b) }) } }
      host.routes.get('/agentos/status').handler({}, res)
    })
    const t = stTok.j?.subsystems?.taskmgr?.token
    if (typeof t === 'string' && t !== '') { taskmgrToken = t; break }
    await new Promise((r) => setTimeout(r, 100))
  }
  check('M3-pre 生成态 token 已回灌（status 自举）', taskmgrToken !== '')
  const imported = await callAction({ action: 'mix-import', key: '' })
  check('M3a mix-import 动作 ok', imported.j?.ok === true, JSON.stringify(imported.j))
  const st2 = await new Promise((resolve) => {
    const res = { headersSent: false, writeHead(s) { this.s = s }, end(b) { resolve({ j: JSON.parse(b) }) } }
    host.routes.get('/agentos/status').handler({}, res)
  })
  const ups = st2.j?.gatewayConfig?.mix?.upstreams ?? []
  check('M3b 导入后 upstreams 两条（GLM/Qwen）', ups.length === 2 && ups.some((u) => u.provider === 'zai-coding-cn' && u.models.length === 2), JSON.stringify(ups.map((u) => u.provider)))
  check('M3c 缺省启用 + 并发默认 4', ups.length === 2 && ups.every((u) => u.enabled === true && u.concurrency === 4))
  const persisted = JSON.parse(await readFile(join(dir, 'agentos-mix.json'), 'utf8'))
  check('M3d 覆盖文件落盘（kind=agentos-mix）', persisted?.kind === 'agentos-mix' && Object.keys(persisted?.upstreams ?? {}).length === 2)

  // ---- M4：mix-upstream-set 热改 + 落盘 ----
  const set1 = await callAction({ action: 'mix-upstream-set', key: 'zai-coding-cn', value: { enabled: false, concurrency: 7, autoModel: 'glm-air' } })
  check('M4a mix-upstream-set ok', set1.j?.ok === true, JSON.stringify(set1.j))
  const set2 = await callAction({ action: 'mix-upstream-set', key: 'zai-coding-cn', value: { concurrency: 0 } })
  check('M4b 非法并发响亮拒绝', set2.j?.ok === false && String(set2.j?.reason).includes('concurrency'))
  const after = JSON.parse(await readFile(join(dir, 'agentos-mix.json'), 'utf8'))
  const zai = after.upstreams['zai-coding-cn']
  check('M4c 热改落盘（enabled=false/concurrency=7/autoModel=glm-air）', zai?.enabled === false && zai?.concurrency === 7 && zai?.autoModel === 'glm-air')

  // ---- M6：经 adapter.stream 委托（假 llm.stream 捕获）----
  const adapter = llm.__adapters.get('agentos-mix')
  // M6a：zai 已禁用（M4）→ auto 只剩 qwen（唯一启用）→ 委托 qwen-max
  const autoChunks = []
  for await (const c of adapter.stream({ provider: 'agentos-mix', model: 'auto', messages: [{ role: 'user', content: 'hi' }], sessionId: undefined })) autoChunks.push(c)
  check('M6a auto 落唯一启用上游 qwen（autoModel=首模型）', llm.__calls.at(-1)?.provider === 'local-qwen' && llm.__calls.at(-1)?.model === 'qwen-max' && autoChunks.length === 2, JSON.stringify(llm.__calls.at(-1)))
  // M6a-2：全部禁用 → auto 响亮 MIX_NO_UPSTREAM
  await callAction({ action: 'mix-upstream-set', key: 'local-qwen', value: { enabled: false } })
  let autoRejected = null
  try {
    for await (const c of adapter.stream({ provider: 'agentos-mix', model: 'auto', messages: [{ role: 'user', content: 'hi' }], sessionId: undefined })) void c
  } catch (e) { autoRejected = e }
  check('M6a-2 全部禁用 → auto 响亮 MIX_NO_UPSTREAM', autoRejected instanceof LlmError && autoRejected.code === 'MIX_NO_UPSTREAM', String(autoRejected?.code))
  await callAction({ action: 'mix-upstream-set', key: 'zai-coding-cn', value: { enabled: true } })
  const chunks2 = []
  for await (const c of adapter.stream({ provider: 'agentos-mix', model: 'zai-coding-cn/glm-air', messages: [{ role: 'user', content: 'hi' }] })) chunks2.push(c)
  check('M6b 显式模型委托透传（provider/model 覆写）', llm.__calls.at(-1)?.provider === 'zai-coding-cn' && llm.__calls.at(-1)?.model === 'glm-air')
  check('M6c 假流 chunks 原样透出', chunks2.length === 2 && chunks2[1]?.type === 'finish')
  const models = await adapter.listModels('agentos-mix')
  check('M6d listModels 动态（auto + glm 两模型）', models[0]?.id === 'auto' && models.some((m) => m.id === 'zai-coding-cn/glm-5.3'))

  for (const c of host.cleanups) await c()
  await tick(100)
} finally {
  await rm(dir, { recursive: true, force: true })
}

// ---- M5：llm 晚挂 → 急挂注册 ----
{
  const host = fakeHost()
  const llm = fakeLlm()
  const port2 = await freePort()
  mod.apply(host.ctx, { port: port2, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })
  await tick(120)
  check('M5a llm 缺席时不注册、不炸', llm.__adapters.size === 0)
  host.provide('llm', llm) // 服务晚激活 → ctx.inject(['llm']) 急挂
  await tick(120)
  check('M5b 晚挂后急挂注册成功', llm.__adapters.has('agentos-mix'))
  for (const c of host.cleanups) await c()
  await tick(80)
}

console.log(`mix-shell-check: ${passed} 项通过${process.exitCode === 1 ? '（有失败 ❌）' : ' ✅'}`)
