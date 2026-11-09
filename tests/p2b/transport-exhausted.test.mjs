/**
 * transport-exhausted.test.mjs — v0.20.1 BUG-2 修复回归：传输层耗尽 → 抛出形态。
 *
 * 背景（2026-11-01 核验 BUG-2）：upstream 连接拒绝时 forwardWithRetry 原样返回
 * 合成 502（空 body、无 x-agentos-error 码头），协调器当普通响应透传——错误契约
 * 违例（errors.ts §5.12「GATE1_EXHAUSTED【抛出形态：传输层耗尽】→ 502 帧」形同
 * 虚设，协调器的 escalate 联动分支为死代码）。修复：ForwardResultDetail 新增
 * transportError 标记（请求阶段失败 / 未提交即断流），forwardWithRetry 穷尽后
 * 抛 GatewayError('GATE1_EXHAUSTED')。
 *
 * 用例：
 *   1  连接拒绝 + maxAttempts=1 → 抛 GATE1_EXHAUSTED（context.attempts=1、lastError 在案）
 *   2  连接拒绝 + 多次重试 → attempts 计数正确（不整轮空转）
 *   3  码集不含 502（§14.1 per-upstream 覆盖）→ 不重试、首试即抛出形态
 *   4  上游真回 5xx（持续 500）→ 维持返回形态（末个 5xx 透传，不发 GATE1_EXHAUSTED 帧）
 *   5  传输错误后上游恢复 → 正常交付（transportError 只影响穷尽形态）
 *   6  网关层 e2e：dead-port upstream → 502 + x-agentos-error: GATE1_EXHAUSTED
 *      + 结构化 error body（§5.12 码头契约，报告的「最小复现」回归锁定）
 *
 * 运行：npm run build 后 `node --test tests/p2b/transport-exhausted.test.mjs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'
import { forwardWithRetry } from '../../dist/kernel/proxy.js'
import { waitForAuditRows } from '../helpers/audit-wait.mjs'

process.env.DS_KEY ??= 'test-key'

// 永远拒绝连接的端口（listen 后立刻 close，端口进入 TIME_WAIT 不可达态）。
async function deadPort() {
  const srv = createServer(() => {})
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  await new Promise((r) => srv.close(r))
  return port
}

test('BUG-2 ①: 连接拒绝 → forwardWithRetry 抛 GATE1_EXHAUSTED（attempts/lastError 在案）', async () => {
  const port = await deadPort()
  await assert.rejects(
    forwardWithRetry({
      upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' },
      apiKey: 'k',
      method: 'POST',
      targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
      deadlineMs: 5000,
    }, 2),
    (e) => {
      assert.equal(e.code, 'GATE1_EXHAUSTED', '机器可读码 = GATE1_EXHAUSTED')
      assert.equal(e.status, 502, '契约映射 502')
      assert.equal(e.context.attempts, 2, 'attempts = Gate1 尝试数')
      assert.ok(typeof e.context.lastError === 'string' && e.context.lastError.length > 0, 'lastError 原文在案')
      return true
    },
  )
})

test('BUG-2 ③: 码集不含 502 → 不重试、首试即抛出形态（语义如实交给配置方）', async () => {
  const port = await deadPort()
  await assert.rejects(
    forwardWithRetry({
      upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' },
      apiKey: 'k',
      method: 'POST',
      targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
      deadlineMs: 5000,
    }, 3, { retryableCodes: [500, 503, 504] }),
    (e) => {
      assert.equal(e.code, 'GATE1_EXHAUSTED')
      assert.equal(e.context.attempts, 1, '码集不含 502 → 首试即穷尽（不重试）')
      return true
    },
  )
})

test('BUG-2 ④: 上游持续 500 → 维持返回形态（末个 5xx 透传，§5.12 定版注）', async () => {
  let hits = 0
  const srv = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      hits++
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'upstream 500' }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const port = srv.address().port
    const r = await forwardWithRetry({
      upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' },
      apiKey: 'k',
      method: 'POST',
      targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
      deadlineMs: 5000,
    }, 2, { retryableCodes: [] }) // 码集空 → 500 也不重试，直接返回形态
    assert.equal(r.status, 500, '持续 5xx 原样透传（返回形态）')
    assert.equal(hits, 1)
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

test('BUG-2 ⑥: 网关层 e2e——dead upstream → 502 + x-agentos-error: GATE1_EXHAUSTED + 结构化 body', async () => {
  const port = await deadPort()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-bug2-'))
  const upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  try {
    const cfg = normalizeConfig({
      port: 0, adminToken: 'bug2-admin', logDir, rpm: null,
      retry: { gate1MaxAttempts: 2, maxTotalAttempts: 6, absorb429Max: 0 },
      upstreams: { dead: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' } },
      gateway: { concurrency: 2, admissionTimeoutMs: 5000, watchdogMs: 10000, drainMs: 500 },
    })
    const gw = await startGateway(cfg)
    try {
      const res = await fetch(`http://127.0.0.1:${gw.port}/dead/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'q' }] }),
      })
      assert.equal(res.status, 502, '契约映射 502')
      assert.equal(res.headers.get('x-agentos-error'), 'GATE1_EXHAUSTED', '机器可读码头在场（BUG-2 核心断言）')
      const body = await res.json()
      assert.equal(body.error?.code, 'GATE1_EXHAUSTED', '结构化 error body（非空体）')
      assert.match(String(body.error?.detail), /transport-layer failure/, 'detail 携带传输层耗尽语义（writeFrame ErrorFrame 形态）')
      // 审计行 outcome = 契约码（非 'ok'——BUG-3 同域回归）；v0.20.1 TEST-1：
      // 审计落盘晚于响应 → 轮询等待（gw.close → dispose 冲刷兜底）。
      const readRows = async () => (await readFile(join(logDir, 'scheduler.ndjson'), 'utf8'))
        .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
      const rows = await waitForAuditRows(readRows, (rs) => rs.some((r) => r.event === 'REQUEST' && r.outcome === 'GATE1_EXHAUSTED'))
      assert.ok(rows.some((r) => r.event === 'REQUEST' && r.outcome === 'GATE1_EXHAUSTED'),
        '审计 REQUEST outcome=GATE1_EXHAUSTED 在场')
    } finally {
      await gw.close()
      upstream.closeAllConnections?.()
      await new Promise((r) => upstream.close(() => r()))
    }
  } finally {
    for (let i = 0; i < 5; i++) {
      try { await rm(logDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); break } catch { await new Promise((r) => setTimeout(r, 100)) }
    }
  }
})

test('AG-7: killed（killAfterMs destroy）→ 终止重试不发第二发（watchdog 竞速后台转发计费泄漏回归）', async () => {
  // 上游挂起不响应 → killTimer（deadlineMs=200ms）destroy → killed=true。
  // 修复前：killed 只作归因标记不参与可重试判定 → Gate1 退避后第二发照发
  //（watchdog 竞速落败的后台转发由此多打一发、跑满时长、token 照计）。
  let hits = 0
  const srv = createServer((req, res) => {
    hits++
    req.resume() // 挂起：永不 writeHead
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const port = srv.address().port
    // 返回形态（非抛 GATE1_EXHAUSTED）：killTimer 与协调器 watchdog race 同刻，
    // 抛出会以微任务时序抢跑 race 翻转 504（H2-b 竞速）——终态 WATCHDOG 由协调器
    // 按 r.killed 收口（gateway 侧 finishWatchdog）。
    const r = await forwardWithRetry({
      upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' },
      apiKey: 'k',
      method: 'POST',
      targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
      deadlineMs: 200,
    }, 3)
    assert.equal(r.killed, true, 'killTimer destroy 归因标记在场')
    assert.equal(r.status, 502, 'killed 载荷 = 被destroy 的合成 502（协调器不透传，改出 504 WATCHDOG）')
    await new Promise((r) => setTimeout(r, 600)) // 覆盖 Gate1 首档退避窗（base 500ms ± 抖动）
    assert.equal(hits, 1, '上游只收到 1 发（修复前第二发照发）')
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(() => r()))
  }
})

// ---------- v0.21.1 P1-1：已收 2xx 头后断流 → 按合成 502 过码集门 ----------

/**
 * 「已收 2xx 头后断流」上游：首个请求写 200 头（flushHeaders）后 20ms 毁 socket，
 * 后续请求正常交付。客户端侧走 proxy `upRes.on('error')` 非 pipe 分支：
 * transportError=true + 实际 status=200（审计合成表中的「第三形态」）。
 */
async function breakAfter200Server() {
  let hits = 0
  const srv = createServer((req, res) => {
    hits++
    req.resume()
    req.on('end', () => {
      if (hits === 1) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.flushHeaders()
        setTimeout(() => res.socket.destroy(), 20)
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, hit: hits }))
      }
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, hits: () => hits }
}

test('v0.21.1 P1-1: 已收 2xx 头后断流 + 码集门（gateway 恒传形态）→ Gate1 重试第二发交付（修复前首错即抛 GATE1_EXHAUSTED）', async () => {
  const { srv, hits } = await breakAfter200Server()
  try {
    const port = srv.address().port
    // 缺省码集（[500,502,503,504]，resolveRetryPolicy 回填）——gateway 接线恒传
    // retryableCodes，修复前：r.status=200 过不了 `>=400` 门 → transport 分支
    // 首错即抛 GATE1_EXHAUSTED（attempts=1），Gate1 透明重试热路径失效。
    const r = await forwardWithRetry({
      upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' },
      apiKey: 'k',
      method: 'POST',
      targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{}'),
      deadlineMs: 5000,
    }, 2, { retryableCodes: [500, 502, 503, 504] })
    assert.equal(hits(), 2, '断流后重试了第二发（修复前 hits 恒 1）')
    assert.equal(r.status, 200, '第二发正常交付')
    assert.notEqual(r.transportError, true, '末次尝试非传输层失败')
    assert.equal(r.error, undefined, '无错误残留')
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(() => r()))
  }
})

test('v0.21.1 P1-1: 码集不含 502 → 2xx 断流照样首试即抛（「语义如实交给配置方」对两种传输形态一致）', async () => {
  const { srv } = await breakAfter200Server()
  try {
    const port = srv.address().port
    await assert.rejects(
      forwardWithRetry({
        upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'DS_KEY' },
        apiKey: 'k',
        method: 'POST',
        targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from('{}'),
        deadlineMs: 5000,
      }, 2, { retryableCodes: [500, 503, 504] }),
      (e) => {
        assert.equal(e.code, 'GATE1_EXHAUSTED')
        assert.equal(e.context.attempts, 1, '码集显式排除 502 → 首试即穷尽（配置方语义保留）')
        return true
      },
    )
  } finally {
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(() => r()))
  }
})
