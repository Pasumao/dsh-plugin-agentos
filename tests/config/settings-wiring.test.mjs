/**
 * settings-wiring.test.mjs — P2-4 设置表单接线（src/index.ts §3b）假宿主回归。
 *
 * 官方形态（KB reference/subsystems/settings.md + cookbook/adding-a-settings-card.md）：
 * SettingsForms 从插件导出的 Config schema 自动投影 .volatile() 字段成设置页表单
 * （role('secret') 脱敏；写入经全量 Config 校验 + 修订号冲突检测后由 ConfigEditor
 * 持久化进 profile patch）。插件侧只需三件可选接线（全部 fail-open，§12.4）：
 *  1. ctx.get('settings') 探测 + configure({auto:true}) 显式认领自动页策略（换 disposer）；
 *  2. 'loader/volatile-update' 监听如实披露（§14.3 收窄定版：运行值保持到重启/重载）；
 *  3. 独立 ctx.effect 清理（disposer + 退订），不触碰 §12 既有清理序。
 *
 * 假宿主仿 scripts/shell-check.mjs fakeHost（cordis 4 Proxy：未声明属性访问抛
 * without-inject），扩展 on/emit 事件面与 settings 服务桩。每例真起网关（freePort）
 * 验证「接线失败不拖垮网关」；t.after 兜底全量 drain（断言失败也不悬空监听，
 * 防 node --test 子进程挂住），§12 清理全程 try/catch 二次执行安全。
 *
 * 运行：`node --test tests/config/settings-wiring.test.mjs`（需先 npm run build）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { connect } from 'node:net'
import { Config } from '../../dist/gateway/schema.js'

const mod = await import(new URL('../../dist/index.js', import.meta.url).href)

const freePort = async () => {
  const srv = createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = connect(port, '127.0.0.1')
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })

/** 最小假宿主 + 事件面（on/emit）+ settings 服务桩工厂。 */
function fakeHost({ services = new Map(), withOn = true, withInject = true } = {}) {
  const cleanups = []
  const listeners = new Map() // event → Set<cb>
  const deferred = []
  const base = {
    effect(cb) { const r = cb(); if (typeof r === 'function') cleanups.push(r) },
    get(name) { return services.get(name) },
  }
  if (withInject) base.inject = (deps, cb) => { deferred.push([deps, cb]) }
  if (withOn) {
    base.on = (event, cb) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(cb)
      return () => listeners.get(event)?.delete(cb)
    }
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
  const emit = (event, payload) => { for (const cb of listeners.get(event) ?? []) cb(payload) }
  const listenerCount = (event) => listeners.get(event)?.size ?? 0
  return { cleanups, ctx, provide, emit, listenerCount }
}

/** settings 服务桩：记录 configure 调用，返回可断言的 disposer。 */
function settingsStub() {
  const calls = []
  const state = { disposed: 0 }
  return {
    calls,
    state,
    svc: { configure(presentation) { calls.push(presentation); return () => { state.disposed++ } } },
  }
}

/** 捕获 fn 期间 stderr 行（apply 披露面断言用）。 */
function captureStderr(fn) {
  const lines = []
  const orig = process.stderr.write
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try { return { result: fn(), lines } } finally { process.stderr.write = orig }
}

const drain = async (host) => { for (const c of host.cleanups) await c() }
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms))
const BARE = (port) => ({ port, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })

/** t.after 兜底清理：断言失败也不悬空网关监听（二次 drain 安全，§12 全 try/catch）。 */
const afterEachDrain = (t, host) => {
  t.after(async () => {
    for (const c of host.cleanups) { try { await c() } catch { /* 已清理过 */ } }
    await settle(60)
  })
}

// ---- 1) settings 在场：configure({auto:true}) 显式认领 + disposer 卫生 ----

test('P2-4: settings 在场 → configure({auto:true}) 恰一次 + wired 披露', async (t) => {
  const port = await freePort()
  const stub = settingsStub()
  const host = fakeHost({ services: new Map([['settings', stub.svc]]) })
  afterEachDrain(t, host)
  const { lines } = captureStderr(() => mod.apply(host.ctx, BARE(port)))
  assert.deepEqual(stub.calls, [{ auto: true }], '官方缺省即 auto=true；显式注册换 disposer 卫生')
  assert.ok(lines.some((l) => l.includes('settings forms wired')), 'wired 披露在案')
  await settle()
  assert.ok(await portOpen(port), '接线不影响网关起监听')
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)), '全量 cleanups 后端口释放')
})

test('P2-4: 卸载清理——settings disposer 被收 + volatile-update 退订（独立 effect，不触碰 §12 序）', async (t) => {
  const port = await freePort()
  const stub = settingsStub()
  const host = fakeHost({ services: new Map([['settings', stub.svc]]) })
  afterEachDrain(t, host)
  mod.apply(host.ctx, BARE(port))
  assert.equal(host.cleanups.length, 2, '两件 effect：设置接线（先）+ 网关生命周期（后）')
  assert.ok(host.listenerCount('loader/volatile-update') >= 1, 'volatile-update 监听已挂')
  await drain(host)
  assert.equal(stub.state.disposed, 1, 'configure disposer 恰执行一次（防 presentations 表跨重载残留）')
  assert.equal(host.listenerCount('loader/volatile-update'), 0, '退订干净')
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

// ---- 2) 缺席 / 残缺 / 抛错：一切 fail-open，网关照起 ----

test('P2-4: settings 缺席（有 inject）→ 静默等晚到、apply 不炸、网关仍起', async (t) => {
  const port = await freePort()
  const host = fakeHost()
  afterEachDrain(t, host)
  let threw = null
  const { lines } = captureStderr(() => { try { mod.apply(host.ctx, BARE(port)) } catch (e) { threw = e } })
  assert.equal(threw, null, '可选服务缺席绝不拖垮壳（§12.4）')
  assert.ok(!lines.some((l) => l.includes('settings forms wired')), '缺席不得声称已接线')
  await settle()
  assert.ok(await portOpen(port), '网关仍起监听')
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

test('P2-4: settings 缺席（无 inject 受限宿主）→ 如实披露 not mounted，网关仍起', async (t) => {
  const port = await freePort()
  const host = fakeHost({ withInject: false })
  afterEachDrain(t, host)
  let threw = null
  const { lines } = captureStderr(() => { try { mod.apply(host.ctx, BARE(port)) } catch (e) { threw = e } })
  assert.equal(threw, null)
  assert.ok(lines.some((l) => l.includes('no settings service') && l.includes('not mounted')), '缺席披露在案')
  await settle()
  assert.ok(await portOpen(port))
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

test('P2-4: settings 在场但无 configure 方法 → fail-open（表单仍靠 schema 投影）', async (t) => {
  const port = await freePort()
  const host = fakeHost({ services: new Map([['settings', {}]]) })
  afterEachDrain(t, host)
  let threw = null
  const { lines } = captureStderr(() => { try { mod.apply(host.ctx, BARE(port)) } catch (e) { threw = e } })
  assert.equal(threw, null)
  assert.ok(lines.some((l) => l.includes('has no configure') && l.includes('fail-open')))
  await settle()
  assert.ok(await portOpen(port))
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

test('P2-4: configure 抛错 → mountOnService 兜住（settings forms failed 披露），网关照起', async (t) => {
  const port = await freePort()
  const host = fakeHost({ services: new Map([['settings', { configure() { throw new Error('host rejected') } }]]) })
  afterEachDrain(t, host)
  let threw = null
  const { lines } = captureStderr(() => { try { mod.apply(host.ctx, BARE(port)) } catch (e) { threw = e } })
  assert.equal(threw, null)
  assert.ok(lines.some((l) => l.includes('settings forms failed') && l.includes('host rejected')))
  await settle()
  assert.ok(await portOpen(port))
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

test('P2-4: ctx.on 不可访问（受限宿主）→ volatile-update 接线 fail-open，网关照起', async (t) => {
  const port = await freePort()
  const host = fakeHost({ withOn: false })
  afterEachDrain(t, host)
  let threw = null
  const { lines } = captureStderr(() => { try { mod.apply(host.ctx, BARE(port)) } catch (e) { threw = e } })
  assert.equal(threw, null)
  assert.ok(lines.some((l) => l.includes('volatile-update wiring failed') && l.includes('fail-open')))
  await settle()
  assert.ok(await portOpen(port))
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

// ---- 3) 晚到急挂（desktop 真机时序：settings 晚于插件壳 apply）----

test('P2-4: settings 晚到 → ctx.inject 急挂 configure（mountOnService 语义）', async (t) => {
  const port = await freePort()
  const host = fakeHost()
  afterEachDrain(t, host)
  const stub = settingsStub()
  captureStderr(() => mod.apply(host.ctx, BARE(port)))
  assert.deepEqual(stub.calls, [], 'apply 时刻缺席 → 未挂')
  host.provide('settings', stub.svc)
  assert.deepEqual(stub.calls, [{ auto: true }], '服务到场 → 补挂恰一次')
  await drain(host)
  assert.equal(stub.state.disposed, 1)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

// ---- 4) loader/volatile-update 披露（§14.3 收窄定版：快照消费，不做白名单外热切）----

test('P2-4: volatile-update 事件 → 如实披露路径 + 重启/重载生效口径；退订后不再披露', async (t) => {
  const port = await freePort()
  const host = fakeHost()
  afterEachDrain(t, host)
  mod.apply(host.ctx, BARE(port))
  const { lines } = captureStderr(() => host.emit('loader/volatile-update', [['gateway', 'concurrency'], ['upstreams']]))
  const disclosure = lines.find((l) => l.includes('config form updated'))
  assert.ok(disclosure, '披露行在案')
  assert.ok(disclosure.includes('gateway.concurrency, upstreams'), '路径数组 join 披露')
  assert.ok(disclosure.includes('restart/reload') && disclosure.includes('§14.3'), '生效口径如实（不做白名单外热切）')
  await drain(host)
  const after = captureStderr(() => host.emit('loader/volatile-update', [['gateway']]))
  assert.ok(!after.lines.some((l) => l.includes('config form updated')), '退订后事件不再披露')
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

// ---- 5) apply 双形态兼容（cordis 加载链喂 schema 输出 vs 测试/假宿主喂裸对象）----

test('P2-4: apply 接受 Config schema 输出（volatile 稳定引用）——unwrap 快照喂 normalizeConfig，网关照起', async (t) => {
  const port = await freePort()
  const host = fakeHost()
  afterEachDrain(t, host)
  const schemaOut = Config({ port, gateway: { concurrency: 3 }, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } } })
  assert.equal(typeof schemaOut.gateway.get, 'function', '前置：schema 输出确为 volatile 引用形态')
  let threw = null
  captureStderr(() => { try { mod.apply(host.ctx, schemaOut) } catch (e) { threw = e } })
  assert.equal(threw, null, 'volatile 引用形态不得炸 apply（unwrapVolatileConfig 解包）')
  await settle()
  assert.ok(await portOpen(port), '网关按解包快照起监听')
  await drain(host)
  await settle(80)
  assert.ok(!(await portOpen(port)))
})

test('P2-4: apply 裸对象形态回归（无 schema 宿主/直调）——机检拒启文案不变（§5.12）', async () => {
  const host = fakeHost()
  let threw = ''
  try { mod.apply(host.ctx, { port: await freePort(), retry: { maxTotalAttempts: 9 } }) } catch (e) { threw = String(e?.message ?? e) }
  assert.ok(threw.includes('total-attempt invariant'), '裸对象直调拒启语义与无 schema 时代逐字一致')
})