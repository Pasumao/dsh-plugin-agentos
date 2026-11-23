#!/usr/bin/env node
/**
 * shell-check.mjs — 插件壳（src/index.ts → dist/index.js）宿主接入自检：
 * 用结构化假宿主（fake webServer + effect 收集器）驱动 apply，验证：
 *  S0 假宿主忠实性：ctx 上未声明属性访问必须抛 without-inject（cordis 4
 *     代理行为；旧版假宿主是普通对象，`ctx.webServer` 只得 undefined，
 *     掩盖了 2026-10-11 Desktop 实炸的属性访问崩溃）；
 *  S1 /agentos/status 路由注册且只读可答；
 *  S2 网关在壳内真正起监听（primary）且 health 经 status 可达；
 *  S3 effect 清理被收集、执行后 drain 停机（端口释放）；
 *  S4 配置机检：非法 maxTotalAttempts 使 apply 即刻抛错（§5.12 响亮失败）；
 *  S4b desktop 形态：get('webServer')=undefined → apply 不炸、网关仍起；
 *  S5 降级路径：端口被异己占用 → apply 不炸，status 报 degraded 503。
 */
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { connect } from 'node:net'

const MOD_URL = new URL('../dist/index.js', import.meta.url).href
const mod = await import(MOD_URL)

let passed = 0
const check = (name, ok, detail = '') => {
  if (!ok) { console.error(`  ❌ ${name}${detail ? ' — ' + detail : ''}`); process.exitCode = 1 } else { passed++; console.log(`  ✅ ${name}`) }
}

/**
 * 最小假宿主：收集 effect 清理函数，记录注册的路由。
 * ctx 用 Proxy 忠实模拟 cordis 4：`get`/`effect` 之外的属性访问一律抛
 * `cannot get property "X" without inject`——插件壳若回退成 `ctx.webServer`
 * 属性探测（0.2.0 的 desktop 崩溃根因），这里会当场炸红而不是静默通过。
 */
function fakeHost({ withWebServer = true } = {}) {
  const cleanups = []
  const routes = new Map()
  const services = new Map(withWebServer
    ? [['webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }]]
    : [])
  const deferred = [] // [deps, cb]——cordis ctx.inject 语义：deps 全部可用的时刻回调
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
  /** 模拟宿主服务晚激活（2026-10-21 真机时序：webServer 晚于插件壳 apply）。 */
  const provide = (svcName, svc) => {
    services.set(svcName, svc)
    for (let i = deferred.length - 1; i >= 0; i--) {
      if (deferred[i][0].every((d) => services.has(d))) { const [, cb] = deferred.splice(i, 1)[0]; cb() }
    }
  }
  return { cleanups, routes, ctx, provide }
}

const freePort = async () => {
  const srv = createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

const httpGet = (port, path) =>
  new Promise((resolve) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', () => resolve({ status: 0, body: '' }))
    req.end()
  })

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = connect(port, '127.0.0.1')
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })

console.log('shell-check（插件壳宿主接入）')

// ---- S0：假宿主忠实性（防测试盲区回归）----
{
  const host = fakeHost()
  let threw = null
  try { host.ctx.webServer } catch (e) { threw = e }
  check('S0 假宿主属性访问抛 without-inject（cordis 代理形态）', threw !== null && String(threw?.message).includes('without inject'))
  check('S0b get("webServer") 可探测（有服务）', host.ctx.get('webServer') !== undefined)
  check('S0c get("webServer") 无服务时得 undefined', fakeHost({ withWebServer: false }).ctx.get('webServer') === undefined)
}

// ---- S1+S2+S3：正常路径 ----
{
  const port = await freePort()
  const host = fakeHost()
  mod.apply(host.ctx, { port, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })
  check('S1a /agentos/status 已注册', host.routes.has('/agentos/status'))
  check('S1b 路由 kind=exact', host.routes.get('/agentos/status')?.kind === 'exact')
  check('S1c effect 清理已收集（P2-4 起两件：设置接线 + 网关生命周期）', host.cleanups.length === 2)

  const st = await new Promise((resolve) => {
    const res = { headersSent: false, writeHead(s, h) { this.s = s; this.h = h }, end(b) { resolve({ status: this.s, body: b }) } }
    host.routes.get('/agentos/status').handler({ method: 'GET' }, res) // P3-10 method 闸：桩请求须带真实 method（非 GET/HEAD → 405）
  })
  const body = JSON.parse(st.body)
  check('S2a 网关 primary 起监听', st.status === 200 && body.ok === true && body.shellMode === 'primary', `status=${st.status}`)
  check('S2b status 透传网关 health', body.gateway?.plugin === 'dsh-plugin-agentos')
  check('S2c 健康端点直接可达', (await httpGet(port, '/__agentos/health')).status === 200)

  for (const c of host.cleanups) await c() // P2-4：设置接线 effect 先注册，网关 drain 在后——全量执行
  await new Promise((r) => setTimeout(r, 80))
  check('S3 effect 停机后端口释放', !(await portOpen(port)))
}

// ---- S4：配置机检响亮失败 ----
{
  const host = fakeHost()
  let threw = ''
  try { mod.apply(host.ctx, { port: await freePort(), retry: { maxTotalAttempts: 9 } }) } catch (e) { threw = String(e?.message ?? e) }
  check('S4 maxTotalAttempts>6 加载即抛（§5.12）', threw.includes('total-attempt invariant'))
}

// ---- S4b：desktop 形态（get('webServer')=undefined）→ apply 正常、网关仍起、路由跳过 ----
{
  const port = await freePort()
  const host = fakeHost({ withWebServer: false })
  let threw = null
  try { mod.apply(host.ctx, { port, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } }) } catch (e) { threw = e }
  check('S4a 无 webServer 服务不炸（desktop 宿主形态）', threw === null)
  await new Promise((r) => setTimeout(r, 120))
  check('S4b 网关仍起监听', await portOpen(port))
  check('S4c 路由未注册（无服务则跳过）', !host.routes.has('/agentos/status'))
  for (const c of host.cleanups) await c()
  await new Promise((r) => setTimeout(r, 80))
  check('S4d effect 停机', !(await portOpen(port)))
}

// ---- S6：服务晚激活（2026-10-21 desktop 真机时序）→ ctx.inject 等到场再挂 ----
{
  const port = await freePort()
  const host = fakeHost({ withWebServer: false })
  mod.apply(host.ctx, { port, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })
  await new Promise((r) => setTimeout(r, 60))
  check('S6a apply 时刻无服务 → 路由未注册', !host.routes.has('/agentos/status'))
  host.provide('webServer', { register(route) { host.routes.set(route.path, route); return () => host.routes.delete(route.path) } })
  check('S6b 服务到场 → /agentos/status 补挂', host.routes.has('/agentos/status'))
  check('S6c 服务到场 → /agentos/tasks 三路由补挂', host.routes.has('/agentos/tasks'))
  for (const c of host.cleanups) await c()
  await new Promise((r) => setTimeout(r, 80))
  check('S6d effect 停机', !(await portOpen(port)))
}

// ---- S5：端口被异己占用 → 降级不炸 ----
{
  const srv = createServer((_q, s) => s.end('x'))
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  const host = fakeHost()
  let threw = null
  try { mod.apply(host.ctx, { port, upstreams: {} }) } catch (e) { threw = e }
  check('S5a 异己端口 apply 不炸（§12.4）', threw === null)
  const st = await new Promise((resolve) => {
    const res = { headersSent: false, writeHead(s) { this.s = s }, end(b) { resolve({ status: this.s, body: b }) } }
    host.routes.get('/agentos/status').handler({ method: 'GET' }, res) // P3-10 method 闸：桩请求须带真实 method（非 GET/HEAD → 405）
  })
  const body = JSON.parse(st.body)
  check('S5b status 报 degraded 503', st.status === 503 && body.degraded === true)
  for (const c of host.cleanups) await c()
  await new Promise((r) => srv.close(r))
}

console.log(process.exitCode ? 'shell-check: 有失败项 ❌' : `shell-check: ${passed} 项通过 ✅`)
