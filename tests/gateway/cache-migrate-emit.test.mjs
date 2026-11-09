/**
 * cache-migrate-emit.test.mjs — v0.21.1 P1-5 修复回归：cache_migrate 补 GatewayEvents 生产者。
 *
 * 背景（2026-11-09 架构审查 P1-5）：池路由/升级的迁移此前只 audit.write 直写审计
 * ——GatewayEvents 上零生产者，CacheTelemetry.onMigrate / stats CACHE_MIGRATE·
 * CACHE_CHURN / 壳层 bus 桥全部挂在 scheduler.events 上等一个永不到来的事件 ⇒
 * cache 快照 migrations 段恒空、churn 告警不可达（整条迁移遥测链死路）。
 *
 * 本文件走真网关 e2e：双成员池 + 会话头绑定 → 摘除绑定成员 key 源（inRegistry
 * = false = 池视角死亡，免熔断时序）→ 同 sid 重发触发 unbound-failover → 断言
 *   ① gw.telemetry.events 上 cache_migrate 到场（t 为 number ms、契约形状）；
 *   ② CacheTelemetry 消费贯通：/scheduler/stats cache.migrations.total ≥ 1。
 *
 * 运行：npm run build 后 `node --test tests/gateway/cache-migrate-emit.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'

process.env.DS_KEY ??= 'test-key'

const okServer = async () => {
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return srv
}

test('P1-5: unbound-failover 迁移经 GatewayEvents 到场 + CacheTelemetry 快照贯通', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-mig-'))
  const srvA = await okServer()
  const srvB = await okServer()
  let gw = null
  try {
    const portA = srvA.address().port
    const portB = srvB.address().port
    const cfg = normalizeConfig({
      port: 0, adminToken: 'mig-admin', logDir, rpm: null,
      retry: { gate1MaxAttempts: 2, maxTotalAttempts: 6, absorb429Max: 0 },
      upstreams: {
        a: { baseUrl: `http://127.0.0.1:${portA}`, apiKeyEnv: 'DS_KEY' },
        b: { baseUrl: `http://127.0.0.1:${portB}`, apiKeyEnv: 'DS_KEY' },
        // 专用入口 alias：§14.2 闸在池路由之前拦**路径 alias**（core.ts :847），
        // 入口不进池、永不摘 key——池成员 a/b 的生灭只经 inRegistry 影响 resolve。
        entry: { baseUrl: `http://127.0.0.1:${portA}`, apiKeyEnv: 'DS_KEY' },
      },
      pools: { p: { members: ['a', 'b'] } },
      gateway: { concurrency: 2, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
    })
    gw = await startGateway(cfg)
    const events = []
    gw.telemetry.events.on('cache_migrate', (p) => events.push(p))

    const send = () => fetch(`http://127.0.0.1:${gw.port}/entry/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agentos-pool': 'p',
        'x-deepseek-harness-session-id': 'sid-mig-1',
      },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'q' }] }),
    })
    // ① 首请求：绑定落成员（首次绑定不计迁移——池路由定版口径）。
    const r1 = await send()
    assert.equal(r1.status, 200)
    assert.equal(events.length, 0, '首次绑定不产生迁移事件（计数口径回归）')
    // ② 摘 key 源制造「绑定成员死亡」（逐成员盲试，最多两轮——绑定必落在 a/b 之一；
    //    每轮试后复原，保证 failover 目标恒活）。inRegistry=false 即池视角死亡，
    //    免熔断开启时序（deterministic，无等待窗口）。
    let migrated = false
    for (const m of ['a', 'b']) {
      cfg.upstreams[m].apiKeyEnv = '__MIG_GONE__'
      const res = await send()
      assert.equal(res.status, 200, 'failover 后仍 200 交付')
      if (events.some((e) => e.why === 'unbound-failover')) {
        cfg.upstreams[m].apiKeyEnv = 'DS_KEY'
        migrated = true
        break
      }
      cfg.upstreams[m].apiKeyEnv = 'DS_KEY'
    }
    assert.ok(migrated, 'unbound-failover 迁移事件经 GatewayEvents 到场（修复前零生产者，events 恒空）')
    const ev = events.find((e) => e.why === 'unbound-failover')
    assert.equal(typeof ev.t, 'number', 'payload 契约 t=number ms（pool.ts ISO 串已在出口转换）')
    assert.ok(Number.isFinite(ev.t) && ev.t > 0)
    assert.ok(typeof ev.pool === 'string' && ev.pool !== '', 'pool id 在场')
    assert.equal(typeof ev.key8, 'string', 'key8（绑定键前 8 位脱敏）在场')
    assert.ok(ev.key8.length <= 8, 'key8 ≤ 8 字符（§14.2 卫生）')
    assert.ok(typeof ev.from === 'string' && ev.from !== '', 'from 成员在场')
    // ③ CacheTelemetry 消费贯通：迁移已入账、快照 migrations 段不再恒空。
    const stats = await (await fetch(`http://127.0.0.1:${gw.port}/scheduler/stats`)).json()
    assert.ok(stats.cache?.migrations?.total >= 1, `/scheduler/stats cache.migrations.total ≥ 1（修复前恒空）`)
    const poolView = stats.cache.migrations.pools?.p
    assert.ok(poolView, 'per-pool 视图在场')
    // 同一次 resolve 可同时产出 unbound-failover + drift（池路由定版口径，
    // p2c/pool.test.mjs「各计一次」）——按存在性断言，不锁 recent[0] 位次。
    assert.ok(poolView.recent.some((r) => r.why === 'unbound-failover'), 'unbound-failover 已入 CacheTelemetry 环形')
    assert.ok(poolView.total >= poolView.recent.length, `total=${poolView.total} ≥ recent=${poolView.recent.length}`)
  } finally {
    if (gw !== null) await gw.close()
    srvA.closeAllConnections?.()
    srvB.closeAllConnections?.()
    await new Promise((r) => srvA.close(() => r()))
    await new Promise((r) => srvB.close(() => r()))
    for (let i = 0; i < 5; i++) {
      try { await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); break } catch { await new Promise((r) => setTimeout(r, 100)) }
    }
  }
})
