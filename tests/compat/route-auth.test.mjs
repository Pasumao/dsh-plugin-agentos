/**
 * tests/compat/route-auth.test.mjs — P2-1（dsh 0.2.2-rc.2 前向兼容）路由显式 auth 机检。
 *
 * 官方依据（kb/extra/upgrade-guide/v0.2.2-rc.2/connection-page-peer）：0.2.2 起
 * webServer 注册接受 auth: 'anonymous'|'required'|'deny'（或同步选择器），缺省
 * required——无 webserver/authorize 决策即 503。本插件四路由（/agentos/status +
 * taskmgr 三口）全部自鉴权（Bearer/Origin/Host 回环硬锚），必须显式 'anonymous'。
 * 0.2.1 系列 register 只读 kind/path/handler、对象原样入表（实现实证）——多出的
 * auth 键被忽略，现版本零行为变化（既有 shellcheck/单测全绿即其验证）。
 *
 * 覆盖：① createTasksRoutes 工厂三路由逐条 auth 声明；② 真实壳 apply 经假宿主
 * 注册的四路由（含 /agentos/status）逐条 auth 声明 + 键面白名单。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createTasksRoutes } from '../../dist/taskmgr/route.js'
import { TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH } from '../../dist/taskmgr/types.js'
import * as shell from '../../dist/index.js'

const AUTH_UNION = new Set(['anonymous', 'required', 'deny'])

/** 最小 publisher 桩（本文件只断言注册形状，不调 handler）。 */
const publisherStub = {
  snapshot: async () => ({ rows: [], reds: [], totals: null, seq: 0, ts: 0 }),
  subscribe: () => () => {},
}
const actionsStub = { execute: async (req) => ({ ok: true, action: req.action, key: req.key }) }

test('P2-1 createTasksRoutes：三路由逐条显式 auth=anonymous（自鉴权路由不依赖宿主凭据墙）', () => {
  const { routes, dispose } = createTasksRoutes(publisherStub, actionsStub, {})
  try {
    assert.equal(routes.length, 3)
    assert.deepEqual(routes.map((r) => r.path), [TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH])
    for (const r of routes) {
      assert.equal(r.kind, 'exact')
      assert.ok(AUTH_UNION.has(r.auth), `auth 取值须在官方 union 内：${r.auth}`)
      assert.equal(r.auth, 'anonymous', `${r.path} 自鉴权 ⇒ 必须显式 anonymous（0.2.2 缺省 required 无决策即 503）`)
      assert.equal(typeof r.handler, 'function')
    }
  } finally {
    dispose()
  }
})

/** shell-check 同款假宿主（cordis 代理忠实形态），但保留完整路由对象（非仅 handler）。 */
function fakeHost() {
  const cleanups = []
  const routes = new Map()
  const services = new Map([['webServer', {
    register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  }]])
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
  return { cleanups, routes, ctx }
}

const freePort = async () => {
  const srv = createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

const until = async (fn, ms = 3000) => {
  const t0 = Date.now()
  while (!fn()) {
    if (Date.now() - t0 > ms) return false
    await new Promise((r) => setTimeout(r, 20))
  }
  return true
}

test('P2-1 真实壳 apply：四路由（status + taskmgr 三口）注册对象逐条带 auth=anonymous', async () => {
  const port = await freePort()
  const host = fakeHost()
  shell.apply(host.ctx, { port, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })
  try {
    assert.ok(await until(() => host.routes.size === 4), `四路由须全部注册（实得 ${host.routes.size}）`)
    for (const path of [shell.STATUS_PATH, TASKS_PATH, TASKS_STREAM_PATH, TASKS_ACTION_PATH]) {
      const r = host.routes.get(path)
      assert.ok(r, `${path} 已注册`)
      assert.equal(r.auth, 'anonymous', `${path} 显式 anonymous`)
      assert.equal(r.kind, 'exact')
      assert.equal(typeof r.handler, 'function')
      // 键面白名单：0.2.1 register 只消费 kind/path/handler；auth 为 0.2.2 前向
      // 声明——不得夹带其他未知键（宿主形状漂移防线）。
      assert.deepEqual(Object.keys(r).sort(), ['auth', 'handler', 'kind', 'path'])
    }
  } finally {
    for (const c of host.cleanups) await c()
    await new Promise((r) => setTimeout(r, 80))
  }
})