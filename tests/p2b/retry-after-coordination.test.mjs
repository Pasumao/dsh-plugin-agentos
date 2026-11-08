/**
 * retry-after-coordination.test.mjs — §19/§5.12 Retry-After 三态协调 端到端（v0.9.0）
 *
 * 测试 ↔ 设计条款对照（DESIGN.md §19/:347/:1016 + docs/p2b-notes.md §3 + docs/rt3-notes.md）：
 *   rt3-a  queueMax=1 端到端透传：恒 429 吸收 2 次后预算耗尽 + 重入队即满水位
 *          → 客户端 429 + surfaced Retry-After（p2b smoke C 拍板形态）
 *   rt3-b  端到端排队消化到 T1 硬顶：park 循环 → 503 QUEUE_TIMEOUT（而非 429），
 *          parked 计数在场、429_PARK 审计、队列未满零透传
 *   rt3-c  park 节流边界（e2e 地板）：过短头 100ms → 每轮 parkMs 钳 500ms
 *   rt3-d  park 节流边界（e2e 天花板）：超长头 45s → parkMs 钳 30s、准入预算内不再转发
 *   rt3-e  park 排队消化成功路径：429 ×2 吸收 → 第 3 次 429 park 500ms → 冷却后
 *          上游恢复 200 → 客户端 200（§19「首选排队消化，429+Retry-After 仅作
 *          队列将满时的最后一档」正例）
 *   rt3-f  shadow 态永不 park（A2 纯代理）：预算耗尽直接透传，两态行为与 v0.9.0 前一致
 *
 * 调度核侧三态判定/水位口径/surfaced ≥ 熔断剩余冷却 的注入时钟直接单测在
 * tests/sched/scheduler-core.test.mjs（33-38）；本文件全部真计时器端到端
 * （进程内 mock 上游 + 随机端口网关，零外部网络零 8391/9001，try/finally 清理）。
 *
 * T1 语义修正的回归面（rt3-b 间接锁定）：准入超时预算自首次到达起算——park
 * 重入不重置等待预算，循环恰在 firstArrival+admissionTimeoutMs 附近被收，
 * 而非逐轮刷新预算无限循环。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'

// §14.2 key 纪律：env 缺失时 upstream 拒绝启用（503）——测试自备 key。
process.env.DS_KEY ??= 'test-key'

/**
 * 429 mock 上游：默认恒 429（retry-after 头可配、null = 不带头）；
 * mode='ok429first' 时前 2 次 429、其后 200（park 排队消化成功路径）。
 */
async function startFakeUpstream({ mode = 'always429', retryAfter = '2' } = {}) {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      void body
      const seq = seen.length
      seen.push(req.url)
      if (mode === 'ok429first' && seq >= 3) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { total_tokens: 1 },
        }))
        return
      }
      const headers = { 'content-type': 'application/json' }
      if (retryAfter !== null) headers['retry-after'] = retryAfter
      res.writeHead(429, headers)
      res.end(JSON.stringify({ error: { message: 'mock 429' } }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const close = async () => {
    server.closeIdleConnections?.()
    await new Promise((r) => server.close(() => r()))
    server.closeAllConnections?.()
  }
  return { port: server.address().port, seen, close }
}

/** 每用例自起一套：mock 上游 + 随机端口网关（port:0）+ 审计/统计读取面。 */
async function startEnv({ mockOpts = {}, gateway = {}, retry = {} } = {}) {
  const mock = await startFakeUpstream(mockOpts)
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-rt3-'))
  const gw = await startGateway(normalizeConfig({
    port: 0, // 随机端口（严禁 8391/9001；实际值从 gw.port 取）
    adminToken: 'rt3-test-admin',
    logDir,
    rpm: null, // 停用令牌桶：排队语义全部由 sem/queue 驱动，排除桶节奏噪声
    upstreams: { mock: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 2, admissionTimeoutMs: 60000, deadlineMs: 600000, ...gateway },
    retry: { gate1MaxAttempts: 2, maxTotalAttempts: 6, absorb429Max: 2, ...retry },
  }))
  assert.notEqual(gw.port, 8391)
  assert.notEqual(gw.port, 9001)
  const base = `http://127.0.0.1:${gw.port}`
  const call = () => fetch(`${base}/mock/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const stats = async () => await (await fetch(`${base}/scheduler/stats`)).json()
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await gw.close()
    await mock.close()
  }
  const audit = async () => {
    const raw = await readFile(join(logDir, 'scheduler.ndjson'), 'utf8')
    return raw.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
  }
  const cleanup = async () => { await rm(logDir, { recursive: true, force: true }) }
  return { gw, base, mock, call, stats, stop, audit, cleanup }
}

const countersOf = (st) => st.scheduler.upstreams.mock.stats

test('rt3-a queueMax=1 端到端透传：恒 429 吸收 2 次后预算耗尽 + 重入队即满水位 → 客户端 429+Retry-After', async () => {
  const env = await startEnv({ mockOpts: { retryAfter: '0.2' }, gateway: { queueMax: 1 } })
  try {
    const r = await env.call()
    assert.equal(r.status, 429, '客户端最终 429（passthrough 档）')
    const ra = r.headers.get('retry-after')
    assert.ok(typeof ra === 'string' && Number(ra) >= 1, `surfaced Retry-After 在场（秒）: ${String(ra)}`)
    const body = await r.json()
    assert.equal(body?.error?.message, 'mock 429', '上游错误体原样透传（不伪造网关码头）')
    assert.equal(r.headers.get('x-agentos-error'), null, '无网关错误码头（透传形态）')
    assert.equal(env.mock.seen.length, 3, '上游恰收 3 次（1 原始 + 2 吸收重排队；第 3 次 429 时水位 (0+1)/1 满格 → 透传）')
    const ms = countersOf(await env.stats())
    assert.deepEqual(
      { a: ms.absorbed429, p: ms.parked429, t: ms.passthrough429 },
      { a: 2, p: 0, t: 1 },
      '三态计数：absorb ×2 → passthrough ×1（queueMax=1 无 park 档）',
    )
    await env.stop()
    const events = await env.audit()
    assert.equal(events.filter((e) => e.event === '429_ABSORB').length, 2, '429_ABSORB 审计 ×2')
    assert.equal(events.filter((e) => e.event === '429_PARK').length, 0, '无 429_PARK')
    const pt = events.filter((e) => e.event === 'REQUEST' && e.outcome === '429-passthrough')
    assert.equal(pt.length, 1)
    assert.equal(pt[0].attempts429, 2, '透传时吸收预算恰耗尽')
  } finally { await env.stop(); await env.cleanup() }
})

test('rt3-b 端到端排队消化到 T1 硬顶：park 循环（2s 头）→ 503 QUEUE_TIMEOUT 而非 429，parked 计数在场、零透传', async () => {
  const env = await startEnv({
    mockOpts: { retryAfter: '2' },
    // 准入预算（自首次到达 5s）先于 T1（30s）耗尽：rt3 语义修正的回归面——
    // park 重入不重置等待预算，循环在 ~5s 被收而非逐轮刷新预算。
    gateway: { admissionTimeoutMs: 5000, deadlineMs: 30000 },
  })
  try {
    const t0 = Date.now()
    const r = await env.call()
    const elapsed = Date.now() - t0
    assert.equal(r.status, 503, `503 而非 429（status=${r.status}）`)
    assert.equal(r.headers.get('x-agentos-error'), 'QUEUE_TIMEOUT', '等待预算耗尽的机器可读码头')
    assert.ok(elapsed >= 4500 && elapsed < 9000, `超时点落在准入预算窗附近（elapsed=${elapsed}ms，自首次到达起算）`)
    const ms = countersOf(await env.stats())
    assert.equal(ms.absorbed429, 2, '前 2 次吸收（预算内）')
    assert.ok(ms.parked429 >= 2, `park 循环在场（parked429=${ms.parked429}）`)
    assert.equal(ms.passthrough429, 0, '队列未满 → 不透传（§19 首选排队消化）')
    assert.ok(env.mock.seen.length >= 4, `park 循环确有重触达上游（seen=${env.mock.seen.length}）`)
    await env.stop()
    const parks = (await env.audit()).filter((e) => e.event === '429_PARK')
    assert.ok(parks.length >= 2, `429_PARK 审计在场（${parks.length} 条）`)
    assert.equal(parks[0].parkMs, 2000, 'parkMs = 上游头 2s（窗内原样不钳）')
    assert.equal(parks[0].attempt, 2, '审计行带吸收预算位置')
  } finally { await env.stop(); await env.cleanup() }
})

test('rt3-c park 节流边界（e2e 地板）：过短头 100ms → 每轮 parkMs 钳 500ms（防热循环）', async () => {
  const env = await startEnv({
    mockOpts: { retryAfter: '0.1' },
    gateway: { admissionTimeoutMs: 1600, deadlineMs: 60000 },
  })
  try {
    const r = await env.call()
    assert.equal(r.status, 503, 'park 循环（每轮 ≥500ms）耗尽准入预算 → 503')
    assert.equal(r.headers.get('x-agentos-error'), 'QUEUE_TIMEOUT')
    await env.stop()
    const parks = (await env.audit()).filter((e) => e.event === '429_PARK')
    assert.ok(parks.length >= 1, `park 审计在场（${parks.length} 条）`)
    assert.ok(parks.every((e) => e.parkMs === 500), `每轮 park 都被钳到地板 500ms（got: ${parks.map((p) => p.parkMs).join(',')}）`)
  } finally { await env.stop(); await env.cleanup() }
})

test('rt3-d park 节流边界（e2e 天花板）：超长头 45s → parkMs 钳 30s，准入预算内不再转发', async () => {
  const env = await startEnv({
    mockOpts: { retryAfter: '45' },
    gateway: { admissionTimeoutMs: 1200, deadlineMs: 60000 },
  })
  try {
    const r = await env.call()
    assert.equal(r.status, 503)
    assert.equal(env.mock.seen.length, 3, '恰 3 次触达（1 原始 + 2 吸收；park 挂起 30s ≫ 准入预算 → 不再转发）')
    await env.stop()
    const parks = (await env.audit()).filter((e) => e.event === '429_PARK')
    assert.equal(parks.length, 1, '只此一次 park（后续轮全被等待预算收掉）')
    assert.equal(parks[0].parkMs, 30000, '45s 头被钳到 30s 封顶（超长冷却本就该透传/放弃，与 Gate1 >120s 直通同型）')
  } finally { await env.stop(); await env.cleanup() }
})

test('rt3-e park 排队消化成功路径：429 ×2 吸收 → 第 3 次 429 park 500ms → 上游恢复 200 → 客户端 200（§19 正例）', async () => {
  const env = await startEnv({ mockOpts: { mode: 'ok429first', retryAfter: '0.5' } })
  try {
    const r = await env.call()
    assert.equal(r.status, 200, '排队消化后交付成功（客户端零感知 429 风暴）')
    const b = await r.json()
    assert.equal(b?.choices?.[0]?.message?.content, 'ok')
    assert.equal(env.mock.seen.length, 4, '恰 4 次触达（2 吸收 + 1 park 冷却后再试 + 成功）')
    const ms = countersOf(await env.stats())
    assert.deepEqual(
      { a: ms.absorbed429, p: ms.parked429, t: ms.passthrough429 },
      { a: 2, p: 1, t: 0 },
      '三态计数：absorb ×2 → park ×1 → 成功交付（无透传）',
    )
    await env.stop()
    const parks = (await env.audit()).filter((e) => e.event === '429_PARK')
    assert.equal(parks.length, 1)
    assert.equal(parks[0].parkMs, 500, 'parkMs = 上游头 500ms（窗内原样）')
  } finally { await env.stop(); await env.cleanup() }
})

test('rt3-f shadow 态永不 park（A2 纯代理）：预算耗尽直接透传，两态行为与 v0.9.0 前一致', async () => {
  const env = await startEnv({ mockOpts: { retryAfter: '1' }, gateway: { mode: 'shadow' } })
  try {
    const r = await env.call()
    assert.equal(r.status, 429, 'shadow 预算耗尽 → 透传（不 park 循环）')
    assert.ok(r.headers.get('retry-after'), 'Retry-After 在场')
    assert.equal(env.mock.seen.length, 3, '恰 3 次触达后透传（无 park 重入轮）')
    const ms = countersOf(await env.stats())
    assert.deepEqual(
      { a: ms.absorbed429, p: ms.parked429, t: ms.passthrough429 },
      { a: 2, p: 0, t: 1 },
      'shadow：absorb ×2 → passthrough ×1，parked 恒 0',
    )
  } finally { await env.stop(); await env.cleanup() }
})
