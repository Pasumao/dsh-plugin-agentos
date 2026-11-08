/**
 * status-auth.test.mjs — AG-4 修复回归：/agentos/status 读面三档闸。
 *
 * 背景（审计 AG-4）：status 经 webServer.register 挂载、不在 dsh 认证墙内，此前
 * 无鉴权回吐生成态 admin token（subsystems.taskmgr.token，v0.20.1 C-1 面板自举
 * 通道）——任意本地无凭据进程裸 GET 即得 token → 直达 taskmgr 动作口（杀 agent/
 * 热改预算/改上游）；且无动作口同款 Origin/Host 回环硬锚（DNS rebinding 可读）。
 *
 * 修复口径（三档）：
 *   - full：有效 agentos Bearer（回灌/配置 token 恒时比对，e14 D1 探活同款）或
 *     宿主浏览器会话（ctx.connection.requestRejection——Host/Origin 围栏 +
 *     dsh-auth cookie；面板同源 fetch 自动带 cookie，C-1 自举不死）；
 *   - denied：connection 在场且裁决拒绝（401）或降级档 Host 非回环（rebinding）；
 *   - readonly：connection 缺席/抛错（假宿主、headless）时剥 token 放行——裸 GET
 *     **拿不到 token**（本文件核心断言），Host 缺席的桩请求按无法核验落 readonly。
 *
 * 关联：AG-12 eqConstantTime 单元（长度不等不 throw——timingSafeEqual 直比会炸）。
 *
 * 运行：npm run build 后 `node --test tests/auth/status-auth.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../dist/index.js'
import { eqConstantTime } from '../../dist/taskmgr/route.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** 假宿主：webServer 捕获路由 + services 注入表 + ctx.inject 记录器（可手动补发）。 */
function fakeHost() {
  const cleanups = []
  const routes = new Map()
  const services = new Map()
  const injected = []
  return {
    cleanups,
    routes,
    services,
    injected,
    ctx: {
      effect(cb) {
        const r = cb()
        if (typeof r === 'function') cleanups.push(r)
      },
      get: (name) => services.get(name),
      on: () => () => {},
      inject(deps, cb) {
        injected.push({ deps, cb })
      },
    },
  }
}

/** 假 res 桩（status handler 只用 writeHead/end/headersSent）。 */
function stubRes() {
  return {
    headersSent: false,
    status: null,
    bodyText: '',
    writeHead(status) { this.status = status; this.headersSent = true; return this },
    end(body) { if (body !== undefined && body !== null) this.bodyText += body.toString() },
  }
}

const reqOf = (headers) => ({ headers })

/** 调 /agentos/status。返回 { status, body | null }（body 解析失败 = null）。 */
async function statusOf(host, headers) {
  const handler = host.routes.get('/agentos/status')
  assert.ok(handler, 'status 路由已注册')
  const res = stubRes()
  await handler(reqOf(headers), res)
  try { return { status: res.status, body: JSON.parse(res.bodyText) } } catch { return { status: res.status, body: null } }
}

/** 等条件成立（路由注册 + 生成 token 回灌）。 */
async function until(fn, { attempts = 60 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return true
    await delay(50)
  }
  return false
}

// ================= AG-4 三档读面闸 =================

test('AG-4 ①: 生成态回灌后，裸 GET（无 Bearer 无会话）拿不到 token（核心断言）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-auth-'))
  const host = fakeHost()
  host.services.set('webServer', {
    register(route) { host.routes.set(route.path, route.handler); return () => host.routes.delete(route.path) },
  })
  try {
    apply(host.ctx, { port: 0, upstreams: {}, logDir: dir })
    // 等路由挂载 + 网关生成 token 落盘 + started.then 回灌完成。
    const token = await until(async () => {
      if (!host.routes.has('/agentos/status')) return false
      try { return (await readFile(join(dir, 'gateway-token.txt'), 'utf8')).trim() } catch { return false }
    }).then(async (ok) => {
      assert.ok(ok, 'status 路由与 gateway-token.txt 均就绪')
      await delay(150) // started.then 回灌窗口
      return (await readFile(join(dir, 'gateway-token.txt'), 'utf8')).trim()
    })
    assert.ok(token.length > 0, '生成态 token 非空')
    const { status, body } = await statusOf(host, { host: '127.0.0.1:52000' })
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.subsystems.taskmgr.auth, true, '回灌后 taskmgr 鉴权已启用')
    assert.equal(body.subsystems.taskmgr.token, undefined, '裸 GET（readonly 档）不披露 token——审计加粗要求')
    // 前后对照：持同值 Bearer 的请求方才可见 token（e14 D1 探活口径不受损）。
    const full = await statusOf(host, { host: '127.0.0.1:52000', authorization: `Bearer ${token}` })
    assert.equal(full.status, 200)
    assert.equal(full.body.subsystems.taskmgr.token, token, '有效 Bearer → full 档回显 token')
    // 错 Bearer：不升档（readonly 仍剥 token）。
    const wrong = await statusOf(host, { host: '127.0.0.1:52000', authorization: 'Bearer wrong-token' })
    assert.equal(wrong.status, 200)
    assert.equal(wrong.body.subsystems.taskmgr.token, undefined, '错 Bearer 不披露 token')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('AG-4 ②: connection 裁决拒绝 → 401；裁决放行 → full 档（面板自举通道）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-auth-'))
  const host = fakeHost()
  host.services.set('webServer', {
    register(route) { host.routes.set(route.path, route.handler); return () => host.routes.delete(route.path) },
  })
  try {
    apply(host.ctx, { port: 0, upstreams: {}, logDir: dir })
    const token = await until(async () => {
      if (!host.routes.has('/agentos/status')) return false
      try { return (await readFile(join(dir, 'gateway-token.txt'), 'utf8')).trim() } catch { return false }
    }).then(async (ok) => {
      assert.ok(ok, 'status 路由与 gateway-token.txt 均就绪')
      return (await readFile(join(dir, 'gateway-token.txt'), 'utf8')).trim()
    })
    await delay(150)
    // 宿主 connection 拒绝（无凭据 curl 形态）→ 401，无任何载荷。
    host.services.set('connection', { requestRejection: () => 401 })
    const denied = await statusOf(host, { host: '127.0.0.1:52000' })
    assert.equal(denied.status, 401)
    assert.equal(denied.body.ok, false)
    assert.equal(denied.body.subsystems, undefined, '拒绝档不给任何子系统视图')
    // 宿主 connection 放行（GUI 浏览器同源 fetch 带 dsh-auth cookie 形态）→ full。
    host.services.set('connection', { requestRejection: () => undefined })
    const boot = await statusOf(host, { host: '127.0.0.1:52000' })
    assert.equal(boot.status, 200)
    assert.equal(boot.body.subsystems.taskmgr.token, token, 'connection 放行 → token 披露（C-1 自举不死）')
    // connection 抛错（宿主形态漂移）→ 降级 readonly：loopback Host 200 剥 token、
    // 非回环 Host（rebinding/伪造域）401。
    host.services.set('connection', { requestRejection: () => { throw new Error('without-inject') } })
    const ro = await statusOf(host, { host: '127.0.0.1:52000' })
    assert.equal(ro.status, 200)
    assert.equal(ro.body.subsystems.taskmgr.token, undefined, '降级档剥 token')
    const rebinding = await statusOf(host, { host: 'evil.example:52000' })
    assert.equal(rebinding.status, 401, '非回环 Host（DNS rebinding）→ 401（hostIsLoopback 硬锚）')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('AG-4 ③: 桩请求（headers 缺席）落 readonly——旧测试直调 handler 不破', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-auth-'))
  const host = fakeHost()
  host.services.set('webServer', {
    register(route) { host.routes.set(route.path, route.handler); return () => host.routes.delete(route.path) },
  })
  try {
    apply(host.ctx, { port: 0, upstreams: {}, logDir: dir })
    assert.ok(await until(() => host.routes.has('/agentos/status')), 'status 路由就绪')
    await delay(150)
    const { status, body } = await statusOf(host, undefined)
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.subsystems.taskmgr.token, undefined, '无 headers（无从核验）也不披露 token')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= AG-12 恒时比较单元 =================

test('AG-12: eqConstantTime 恒等 true / 不等 false / 长度不等不 throw（sha256 定长摘要）', () => {
  assert.equal(eqConstantTime('abc', 'abc'), true)
  assert.equal(eqConstantTime('abc', 'abd'), false)
  assert.equal(eqConstantTime('abc', 'abcd'), false, '长度不等不 throw——timingSafeEqual 直比会炸')
  assert.equal(eqConstantTime('', ''), true)
  assert.equal(eqConstantTime('a'.repeat(64), 'b'.repeat(64)), false)
  assert.equal(eqConstantTime('Bearer x', 'Bearer y'), false)
})
