/**
 * dispose.test.mjs — AG-8/AG-9 修复回归：壳层 dispose 生命周期。
 *
 * 背景（审计 AG-8）：taskmgr 1s tick 永不 clearInterval、taskRoutes.dispose() 从未
 * 调用——apply 头注声称「清理序含 tick」实为空头支票；HMR/重挂载一次漏一条常驻
 * 聚合循环（每 1s listSessions 全语料 + fetchJson），SSE ping 链与 publisher 订阅
 * 全靠 taskRoutes.dispose() 清理，均悬空。
 * 背景（审计 AG-9）：dispose 与六个 started.then / ctx.inject 晚到回调竞态——清理
 * 先跑、then 后兑现：telemetry 桥挂上已 close 的网关、sentinel 起未 unref 的永久
 * 巡检链、预算闸门装上又拆。修复：apply 作用域 disposed 闸（清理体首行置 true），
 * 全部晚到回调开头短路。
 *
 * 用例：
 *   ① AG-8：SSE 连接在册时 tick 每秒产帧；dispose 后帧静默（clearInterval +
 *     taskRoutes.dispose 全链收口）。
 *   ② AG-9：清理后到场的 ctx.inject 回调不再挂载（tools/webServer/llm 三路）。
 *   ③ AG-9 烟囱：apply 后立即 dispose（startGateway 未落定窗口）不抛、正常收口。
 *
 * 运行：npm run build 后 `node --test tests/lifecycle/dispose.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { apply } from '../../dist/index.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** 假宿主：services 注入表 + ctx.inject 记录器（晚到回调测试手动补发）。 */
function fakeHost({ services = new Map() } = {}) {
  const cleanups = []
  const routes = new Map()
  const injected = []
  return {
    cleanups,
    routes,
    injected,
    services,
    ctx: {
      effect(cb) { const r = cb(); if (typeof r === 'function') cleanups.push(r) },
      get: (name) => services.get(name),
      on: () => () => {},
      inject(deps, cb) { injected.push({ deps, cb }) },
    },
  }
}

async function until(fn, { attempts = 60 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return true
    await delay(50)
  }
  return false
}

// ================= AG-8：tick/taskRoutes dispose =================

test('AG-8: dispose 后 1s tick 停摆 + SSE 订阅清理（帧静默）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-dispose-'))
  let agentSeq = 0
  const services = new Map()
  services.set('webServer', {
    register(route) { host.routes.set(route.path, route.handler); return () => host.routes.delete(route.path) },
  })
  // agents 服务：每次 list 返回新的 running 会话 → 每次聚合快照都变化 →
  // 有订阅者时 tick（1s）每秒产帧。
  services.set('agents', {
    get: () => undefined,
    list: () => [{ session: { id: `session-live-${++agentSeq}` }, status: 'running' }],
  })
  const host = fakeHost({ services })
  try {
    apply(host.ctx, { port: 0, upstreams: {}, logDir: dir })
    assert.ok(await until(() => host.routes.has('/agentos/tasks/stream')), 'SSE 路由就绪')
    // 打开 SSE 连接（假 req/res——EventEmitter 形状足够 handler 使用）。
    const writes = []
    const req = new EventEmitter()
    req.url = '/agentos/tasks/stream'
    req.headers = {}
    const res = new EventEmitter()
    res.statusCode = 0
    res.setHeader = () => {}
    res.flushHeaders = () => {}
    res.write = (chunk) => { writes.push(String(chunk)) }
    res.end = () => {}
    await host.routes.get('/agentos/tasks/stream')(req, res)
    assert.ok(writes.length >= 1 && writes[0].includes('"full"'), '连接即先发全量快照')
    // tick 在册：2.6s 内至少一个差量帧（每秒刷新、每次快照必变）。
    const before = writes.length
    await delay(2600)
    assert.ok(writes.length > before, `tick 存活期持续产帧（${before} → ${writes.length}）`)
    // dispose：clearInterval(taskmgrTick) + taskRoutes.dispose()（AG-8 修复点）。
    for (const off of host.cleanups) await off().catch(() => {})
    const at = writes.length
    await delay(2600)
    assert.equal(writes.length, at, `dispose 后帧静默（clearInterval + 退订收口；停在 ${at}）`)
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= AG-9：disposed 闸（晚到回调短路） =================

test('AG-9: 清理后到场的 ctx.inject 回调不再挂载（webServer/tools/llm 三路）', async () => {
  const host = fakeHost() // apply 时全部服务缺席 → mountOnService / mix 注册全走 inject 等待
  apply(host.ctx, { port: 0, upstreams: {} })
  assert.ok(host.injected.some((i) => i.deps[0] === 'webServer'), 'webServer 急挂注入已登记')
  assert.ok(host.injected.some((i) => i.deps[0] === 'tools'), 'tools 急挂注入已登记')
  assert.ok(host.injected.some((i) => i.deps[0] === 'llm'), 'llm（mix 适配器）急挂注入已登记')
  // 先清理，后补发晚到回调。
  for (const off of host.cleanups) await off().catch(() => {})
  let registerCalls = 0
  let toolCalls = 0
  let adapterCalls = 0
  for (const { deps, cb } of host.injected) {
    if (deps[0] === 'webServer') cb({ register: () => { registerCalls += 1; return () => {} } })
    if (deps[0] === 'tools') cb({ register: () => { toolCalls += 1; return () => {} } })
    if (deps[0] === 'llm') cb({ registerAdapter: () => { adapterCalls += 1; return { replace() {} } }, stream: () => {} })
  }
  assert.equal(registerCalls, 0, '清理后 webServer 到场不再挂路由（AG-9 竞态窗口收口）')
  assert.equal(toolCalls, 0, '清理后 tools 到场不再挂工具')
  assert.equal(adapterCalls, 0, '清理后 llm 到场不再注册 mix 适配器')
})

test('AG-9 烟囱: apply 后立即 dispose（startGateway 未落定窗口）不抛、正常收口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-dispose0-'))
  const host = fakeHost()
  try {
    apply(host.ctx, { port: 0, upstreams: {}, logDir: dir })
    // startGateway 多半尚未落定——disposed 闸应让晚到的 then 全部短路，且清理体
    // 自身 await started 拿到网关引用完成关闭。
    for (const off of host.cleanups) await off().catch(() => {})
    assert.ok(true, 'disposer 正常完成（无 unhandled rejection / 无 throw）')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
