/**
 * alias-guard.test.mjs — AG-5 修复回归：upstream alias 原型链防护。
 *
 * 背景（审计 AG-5）：alias 裸查走原型链——`cfg.upstreams['__proto__']` 命中
 * Object.prototype 访问器返回非 undefined 过掉守卫，applyPatchTo 把攻击者可控
 * baseUrl/apiKey 写上原型（进程级污染）；`constructor` 形状合法但同为继承键，
 * 经覆盖文件**持久化**并造出 `/constructor/v1/chat/completions` 无鉴权转发路由。
 * 修复：三处活路径（upstream-set 动作 / 覆盖文件 load+merge / 网关数据面）一律
 * 过 isSafeUpstreamAlias（RE 拒 `__proto__` 形状 + 显式拒 constructor/prototype）
 * 或 Object.hasOwn（own-property 限定）。
 *
 * 路径：
 *   ① mergeUpstreamOverride（启动合并）——原型键拒收 + Object.prototype 零污染
 *   ② loadUpstreamOverride（覆盖文件加载）——文件里的危险键收 invalid 不进表
 *   ③ upstream-set 动作（apply + taskmgr 动作路由全链）——invalid-upstream-alias
 *   ④ 数据面 URL alias（真网关 HTTP）——/__proto__/…、/constructor/… 回落 404
 *
 * 运行：npm run build 后 `node --test tests/auth/alias-guard.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { apply } from '../../dist/index.js'
import { normalizeConfig, startGateway, HEALTH_PATH } from '../../dist/gateway/core.js'
import { loadUpstreamOverride, mergeUpstreamOverride, overridePath } from '../../dist/upstream/upstream-admin.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

const EVIL = { baseUrl: 'http://evil.example', apiKey: 'sk-evil' }

/** 原型污染哨兵：任何断言前先确认 Object.prototype 干净。 */
function assertCleanPrototype(msg) {
  assert.equal(({}).baseUrl, undefined, `${msg}：Object.prototype.baseUrl 未被写上`)
  assert.equal(({}).apiKey, undefined, `${msg}：Object.prototype.apiKey 未被写上`)
  assert.ok(!Object.prototype.hasOwnProperty.call({}, 'polluted'), `${msg}：无污染残留`)
}

// ================= ① 启动合并 mergeUpstreamOverride =================

test('AG-5 ①: merge 拒收 __proto__/constructor，Object.prototype 零污染', () => {
  const cfg = normalizeConfig({ upstreams: { real: { baseUrl: 'https://api.example.com', apiKeyEnv: 'DS_KEY' } } })
  const patches = JSON.parse(`{"__proto__": ${JSON.stringify(EVIL)}, "constructor": ${JSON.stringify(EVIL)}, "real": {"class": "big"}}`)
  const notes = mergeUpstreamOverride(cfg, patches)
  assertCleanPrototype('merge 后')
  assert.ok(({}).baseUrl === undefined)
  assert.deepEqual(Object.keys(cfg.upstreams), ['real'], 'cfg.upstreams 不新增键')
  assert.equal(cfg.upstreams.real.class, 'big', '合法 alias 照常合并')
  assert.equal(notes.filter((n) => n.includes('__proto__')).length, 1, '__proto__ 响亮跳过')
  assert.equal(notes.filter((n) => n.includes('constructor')).length, 1, 'constructor 响亮跳过')
  assertCleanPrototype('merge 断言后')
})

// ================= ② 覆盖文件 loadUpstreamOverride =================

test('AG-5 ②: 覆盖文件里的 __proto__/constructor 键收 invalid 不进表（持久化污染堵死）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-alias-'))
  try {
    const file = overridePath(dir)
    // 手写 JSON（stringify 自有 __proto__ 键跨版本行为不稳，直接写原始文本）。
    await writeFile(file, `{"kind":"agentos-upstreams","upstreams":{"__proto__":${JSON.stringify(EVIL)},"constructor":${JSON.stringify(EVIL)},"real":{"class":"little"}}}\n`, 'utf8')
    const { upstreams, invalid } = loadUpstreamOverride(file)
    assertCleanPrototype('load 后')
    assert.deepEqual(Object.keys(upstreams), ['real'], '危险键不进表')
    assert.equal(upstreams.real.class, 'little')
    assert.equal(invalid.filter((l) => l.includes('__proto__')).length, 1, '__proto__ 收 invalid（响亮忽略）')
    assert.equal(invalid.filter((l) => l.includes('constructor')).length, 1, 'constructor 收 invalid（响亮忽略）')
    assertCleanPrototype('load 断言后')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= ③ upstream-set 动作全链（apply + 动作路由） =================

/** 假宿主（webServer 捕获路由 + services 表）。 */
function fakeHost() {
  const cleanups = []
  const routes = new Map()
  const services = new Map()
  return {
    cleanups,
    routes,
    services,
    ctx: {
      effect(cb) { const r = cb(); if (typeof r === 'function') cleanups.push(r) },
      get: (name) => services.get(name),
      on: () => () => {},
      inject() { /* 测试手动不补发——apply 时 llm/webServer 已在场 */ },
    },
  }
}

/** 动作路由请求桩（req 走事件流喂 body）。 */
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

test('AG-5 ③: upstream-set 动作对 __proto__/constructor 拒绝（invalid-upstream-alias），零污染', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-alias-'))
  const host = fakeHost()
  host.services.set('webServer', {
    register(route) { host.routes.set(route.path, route.handler); return () => host.routes.delete(route.path) },
  })
  try {
    apply(host.ctx, { port: 0, upstreams: { real: { baseUrl: 'https://api.example.com', apiKeyEnv: 'DS_KEY' } }, logDir: dir })
    for (let i = 0; i < 60 && !host.routes.has('/agentos/tasks/action'); i++) await delay(50)
    const action = host.routes.get('/agentos/tasks/action')
    assert.ok(action, '动作路由已注册')
    // 等网关 primary 就绪 + 生成 token 回灌（动作口 Bearer 闸，v0.20.1 C-1）。
    // status handler 内部自等 started——shellMode 在场即就绪。
    const { readFile } = await import('node:fs/promises')
    let token = ''
    for (let i = 0; i < 60; i++) {
      const res0 = stubRes()
      await host.routes.get('/agentos/status')({ headers: {}, method: 'GET' }, res0) // P3-10 method 闸：桩请求须带真实 method
      const b0 = JSON.parse(res0.bodyText)
      if (b0.ok === true && typeof b0.shellMode === 'string') {
        try { token = (await readFile(join(dir, 'gateway-token.txt'), 'utf8')).trim() } catch { /* 下轮重试 */ }
        if (token !== '' && b0.subsystems?.taskmgr?.auth === true) break
      }
      await delay(50)
    }
    assert.ok(token !== '', '生成 token 已落盘')
    for (const alias of ['__proto__', 'constructor', 'prototype']) {
      const req = actionReq({ action: 'upstream-set', key: alias, value: EVIL })
      req.headers = { authorization: `Bearer ${token}` }
      const res = stubRes()
      await action(req, res)
      const body = JSON.parse(res.bodyText)
      assert.equal(body.ok, false, `${alias} 被拒`)
      assert.equal(body.reason, 'invalid-upstream-alias', `${alias} 拒因明确`)
    }
    assertCleanPrototype('动作链后')
    // 合法 alias 照常通过（网关 primary 已起 → 热改生效）。
    const reqOk = actionReq({ action: 'upstream-set', key: 'real', value: { class: 'big' } })
    reqOk.headers = { authorization: `Bearer ${token}` }
    const res = stubRes()
    await action(reqOk, res)
    const okBody = JSON.parse(res.bodyText)
    assert.equal(okBody.ok, true, '合法 alias 热改不受闸影响')
    assertCleanPrototype('合法热改后')
  } finally {
    for (const off of host.cleanups) await off().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

// ================= ④ 数据面 URL alias（真网关 HTTP） =================

test('AG-5 ④: 数据面 /__proto__/… 与 /constructor/… 落 404（own-property 限定），真实上游不受影响', async () => {
  process.env.DS_KEY ??= 'test-key'
  const cfg = normalizeConfig({ port: 0, upstreams: { real: { baseUrl: 'https://api.example.com', apiKeyEnv: 'DS_KEY' } } })
  const gw = await startGateway(cfg)
  try {
    const get = (path) => fetch(`http://127.0.0.1:${gw.port}${path}`).then(async (r) => ({ status: r.status, body: await r.json() }))
    const proto = await get('/__proto__/v1/chat/completions')
    assert.equal(proto.status, 404, '__proto__ 不再命中 Object.prototype 过掉守卫')
    const ctor = await get('/constructor/v1/chat/completions')
    assert.equal(ctor.status, 404, 'constructor 不再命中继承键')
    const protoPass = await get('/__proto__/v1/models')
    assert.equal(protoPass.status, 404, '直通形状同样 404')
    const real = await get('/real/v1/models')
    assert.notEqual(real.status, 404, '真实上游 alias 不受闸影响（转发路径照常）')
    assertCleanPrototype('数据面后')
  } finally {
    await gw.close()
  }
})
