/**
 * gw-fixes.test.mjs — v0.20.1 BUG-3 / A-D2 修复回归（网关层 e2e）。
 *
 * BUG-3（2026-11-01 核验）：终态 5xx/4xx 透传在 gateway 终态写路径恒审计
 * outcome:'ok'——E11 对账 filter outcome==='ok' 把失败计成功。修复：outcome 按
 * 状态分类（≥500 'upstream-5xx' / ≥400 'upstream-4xx' / 其余 'ok'，与 drop()
 * 调度侧同口径族）。
 *
 * A-D2（同报告）：池 id 路径寻址 404——upstream 注册表 404 先于池解析，
 * PoolManager.pickPool 的 viaAlias 分支不可达（§5.8.3「路径 alias 命中池表同样
 * 走池」不成立）。修复：alias 非上游但命中池表 → 占位 upstream 放行进协调器，
 * 成员经 viaAlias 采纳；非调度端点 / 未知 alias 维持 404。
 *
 * 端口纪律：22913-22914（mock 动态端口）。测试完关服，零残留监听。
 * 运行：npm run build 后 `node --test tests/gateway/`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'
import { waitForAuditRows } from '../helpers/audit-wait.mjs'

process.env.DS_KEY ??= 'test-key'

const MESSAGES = { messages: [{ role: 'user', content: 'q' }] }

/** 起 mock 上游（可编程 status）。 */
async function startMock(statusFn) {
  const hits = []
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const url = req.url ?? ''
      hits.push(url)
      const { status, body } = statusFn(url)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body ?? { choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, hits, port: srv.address().port }
}

async function withTmp(fn) {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-gwfix-'))
  try {
    return await fn(logDir)
  } finally {
    for (let i = 0; i < 5; i++) {
      try { await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); break } catch { await new Promise((r) => setTimeout(r, 100)) }
    }
  }
}

test('BUG-3: 持续 500 透传审计 outcome=upstream-5xx；200 落地 outcome=ok；404 透传 outcome=upstream-4xx', async () => {
  await withTmp(async (logDir) => {
    let mode = 500
    const mock = await startMock(() => mode === 500
      ? { status: 500, body: { error: 'boom' } }
      : mode === 404
        ? { status: 404, body: { error: 'nope' } }
        : { status: 200 })
    const gw = await startGateway(normalizeConfig({
      port: 0, adminToken: 'gwfix', logDir, rpm: null,
      retry: { gate1MaxAttempts: 1, maxTotalAttempts: 6, absorb429Max: 0 },
      upstreams: { u1: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'DS_KEY' } },
      gateway: { mode: 'enforce', concurrency: 2, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
    }))
    try {
      const post = () => fetch(`http://127.0.0.1:${gw.port}/u1/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(MESSAGES),
      })
      const r5 = await post()
      assert.equal(r5.status, 500, '持续 5xx 原样透传（返回形态定版）')
      mode = 404
      const r4 = await post()
      assert.equal(r4.status, 404)
      mode = 200
      const r2 = await post()
      assert.equal(r2.status, 200)
      await gw.close()
      // v0.20.1 TEST-1：审计落盘晚于响应（flush = microtask+异步 I/O）→ 轮询等待
      // 三类 outcome 行齐（dispose 冲刷兜底，轮询只防极端调度滞后）。
      const readRows = async () => (await readFile(join(logDir, 'scheduler.ndjson'), 'utf8'))
        .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
        .filter((e) => e.event === 'REQUEST')
      const rows = await waitForAuditRows(readRows, (rs) =>
        rs.some((r) => r.outcome === 'upstream-5xx') && rs.some((r) => r.outcome === 'upstream-4xx') && rs.some((r) => r.outcome === 'ok'))
      assert.ok(rows.some((r) => r.outcome === 'upstream-5xx' && r.status === 500), '500 透传 → outcome=upstream-5xx（BUG-3 核心断言）')
      assert.ok(rows.some((r) => r.outcome === 'upstream-4xx' && r.status === 404), '404 透传 → outcome=upstream-4xx')
      assert.ok(rows.some((r) => r.outcome === 'ok' && r.status === 200), '200 落地 → outcome=ok（不误伤）')
    } finally {
      await gw.close().catch(() => {})
      mock.srv.closeAllConnections?.()
      await new Promise((r) => mock.srv.close(() => r()))
    }
  })
})

test('A-D2: 池 id 路径寻址 /<poolId>/v1/chat/completions 走池；非调度路径维持 404', async () => {
  await withTmp(async (logDir) => {
    const mock = await startMock((url) => ({ status: 200, body: { url, choices: [{ message: { role: 'assistant', content: 'ok' } }] } }))
    const gw = await startGateway(normalizeConfig({
      port: 0, adminToken: 'gwfix', logDir, rpm: null,
      retry: { gate1MaxAttempts: 1, maxTotalAttempts: 6, absorb429Max: 0 },
      upstreams: {
        litA: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'DS_KEY' },
        bigB: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'DS_KEY' },
      },
      pools: { p1: { members: ['litA', 'bigB'] } },
      gateway: { mode: 'enforce', concurrency: 2, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
    }))
    try {
      const base = `http://127.0.0.1:${gw.port}`
      // 池 id 路径寻址（A-D2 核心断言——此前 404 unknown upstream p1）
      const r = await fetch(`${base}/p1/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(MESSAGES),
      })
      assert.equal(r.status, 200, '池 id 路径寻址进调度（viaAlias 分支可达）')
      // affinity 视图确认确实走了池（绑定落表）
      const stats = await (await fetch(`${base}/scheduler/stats`)).json()
      assert.equal(stats.affinity.pools.p1.bindings, 1, '请求经池放置并绑定')
      // 非调度路径（passthrough 域）→ 池 id 无 baseUrl 可直通 → 404 明示
      const rp = await fetch(`${base}/p1/healthz`)
      assert.equal(rp.status, 404)
      assert.match(String((await rp.json()).error?.detail ?? ''), /scheduled endpoint/, '404 detail 指明池 alias 只支持调度端点')
      // 未知 alias 维持 404（不误放行）
      const ru = await fetch(`${base}/nope/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(MESSAGES),
      })
      assert.equal(ru.status, 404)
    } finally {
      await gw.close()
      mock.srv.closeAllConnections?.()
      await new Promise((r) => mock.srv.close(() => r()))
    }
  })
})

test('AG-17: 直通（§5.10）中途上游错误 → 头已出时就地收尾，客户端不悬挂', async () => {
  // 上游先回 200 头 + 部分 body，随后毁 socket——此时 rawPassthrough 的 res 已
  // headersSent（upRes.pipe 已开始），up 'error' 里 writeHead(502) 抛
  // ERR_HTTP_HEADERS_SENT 被吞 → 客户端悬挂到超时（修复前）。修复后：头已出 →
  // res.end() 就地终结 chunked 流，客户端拿到确定性流尾。
  await withTmp(async (logDir) => {
    const upstream = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"partial":')
        setTimeout(() => { res.socket?.destroy() }, 50) // 中途毁上游响应
      })
    })
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
    try {
      const cfg = normalizeConfig({
        port: 0, adminToken: 'ag17-admin', logDir, rpm: null,
        upstreams: { mock: { baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKeyEnv: 'DS_KEY' } },
        gateway: { mode: 'enforce', concurrency: 2, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
      })
      const gw = await startGateway(cfg)
      try {
        // /v1/embeddings 非 scheduled 端点 → §5.10 直通
        const res = await fetch(`http://127.0.0.1:${gw.port}/mock/v1/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: 'x' }),
        })
        assert.equal(res.status, 200, '部分响应头已透出（headersSent 前置成立）')
        const body = await Promise.race([
          res.text(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('AG-17: 客户端悬挂——中途上游错误后响应流未终结')), 3000)),
        ])
        assert.equal(body, '{"partial":', '已透出的部分 body 原样到达，流正常终结（不悬挂）')
      } finally {
        await gw.close()
      }
    } finally {
      upstream.closeAllConnections?.()
      await new Promise((r) => upstream.close(() => r()))
    }
  })
})

test('P3-12: 请求体超 16MB → 413 REQUEST_OVERSIZE（不再冒用 ADMISSION_TIMEOUT 污染准入超时对账）', async () => {
  await withTmp(async (logDir) => {
    const cfg = normalizeConfig({
      port: 0, adminToken: 'p312-admin', logDir, rpm: null,
      upstreams: { mock: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'DS_KEY' } },
      gateway: { mode: 'enforce', concurrency: 2, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
    })
    const gw = await startGateway(cfg)
    try {
      // 16MB + 1 字节 body（阈值 MAX_BODY_BYTES = 16*1024*1024）
      const big = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61)
      const t0 = Date.now()
      const res = await fetch(`http://127.0.0.1:${gw.port}/mock/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: big,
      })
      assert.equal(res.status, 413, `专用码映射 413（实际 ${res.status}）`)
      assert.equal(res.headers.get('x-agentos-error'), 'REQUEST_OVERSIZE', '机器可读码头 = REQUEST_OVERSIZE（修复前 ADMISSION_TIMEOUT）')
      const b = await res.json()
      assert.equal(b?.error?.code, 'REQUEST_OVERSIZE')
      assert.ok(Date.now() - t0 < 10000)
      // 不带 Retry-After（413 无冷却语义；ADMISSION_TIMEOUT 帧会带）
      assert.equal(res.headers.get('retry-after'), null, '413 不携带 Retry-After（准入超时对账口径不再被污染）')
    } finally {
      await gw.close()
    }
  })
})

test('AG-26: watchdog kill（无交付离场）→ break 事实落盘 + /scheduler/stats deliveryLedger 段可查', async () => {
  // 壳层主实例（index.ts）在本批边界外，gateway 补账实例的 e2e 直接经 startGateway：
  // commit/deliver 由网关侧事件桥自建视图（纯内存——补账实例 persistKinds 只落
  // break），break 在 watchdog kill 时落 delivery.ndjson（与壳层主实例同文件，
  // 事实流水聚合）。修复前：全 src 无 ledger.break( 调用，无交付请求恒 open/stale。
  const hold = createServer((req, res) => { req.resume() /* 挂起：watchdog 击杀 */ })
  await new Promise((r) => hold.listen(0, '127.0.0.1', r))
  try {
    await withTmp(async (logDir) => {
      const cfg = normalizeConfig({
        port: 0, adminToken: 'ag26-admin', logDir, rpm: null,
        upstreams: { mock: { baseUrl: `http://127.0.0.1:${hold.address().port}`, apiKeyEnv: 'DS_KEY' } },
        gateway: { mode: 'enforce', concurrency: 1, admissionTimeoutMs: 30000, watchdogMs: 300, drainMs: 500 },
      })
      const gw = await startGateway(cfg)
      try {
        const r = await fetch(`http://127.0.0.1:${gw.port}/mock/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'q' }] }),
        })
        assert.equal(r.status, 504, 'WATCHDOG 504（竞速前置）')
        // 网关侧补账视图：commit（admission 桥）→ open；break（drop timeout-kill）→ broken
        const stats = await (await fetch(`http://127.0.0.1:${gw.port}/scheduler/stats`)).json()
        assert.ok(stats.deliveryLedger, 'deliveryLedger 段在场')
        assert.equal(stats.deliveryLedger.reconcile.broken, 1, `break 事实入账（实际 ${JSON.stringify(stats.deliveryLedger.reconcile)}）`)
        assert.equal(stats.deliveryLedger.snapshot.factsAppended, 2, 'factsAppended = commit(1) + break(1)（视图计数，非落盘行数）')
        // 落盘面：delivery.ndjson 含 break 行（reason=timeout-kill）
        const { readFileSync } = await import('node:fs')
        const { join } = await import('node:path')
        const rows = readFileSync(join(logDir, 'delivery.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
        const brk = rows.find((x) => x.kind === 'break')
        assert.ok(brk, 'break 行落盘（壳层主实例同文件聚合的前提）')
        assert.equal(brk.reason, 'timeout-kill')
      } finally {
        await gw.close()
      }
    })
  } finally {
    hold.closeAllConnections?.()
    await new Promise((r) => hold.close(() => r()))
  }
})
