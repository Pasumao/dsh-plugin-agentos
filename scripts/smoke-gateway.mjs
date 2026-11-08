/**
 * smoke-gateway.mjs — 网关内核集成冒烟（离线：内嵌极简 mock 上游，零外部依赖），
 * 驱动 ../dist/ 编译产物。`npm run smoke`，退出码 0/1。
 *
 * 场景（对应 JS 版 smoke-gateway.mjs 断言面，契约化改写）：
 *   A 排队与在途上限   fanout 6 × capacity 2 → 全 200、mock maxInFlight ≤ 2、429=0
 *   B Gate1 透明重试   上游首试 503 → 客户端 200 零感知、上游恰收 2 次
 *   C 429 吸收/透传    上游恒 429 → 吸收 2 次后透传（客户端 429 + Retry-After）
 *   D watchdog         准入超时 QUEUE_TIMEOUT + 短 deadlineMs → WATCHDOG
 *   E 未知端点直通     /<upstream>/v1/models 直通不排队不计数
 *   F drain            admin/drain（回环+Bearer）后新请求 DRAIN(503)
 *   G 单例             第二实例同端口启动 → client 模式（§5.9）
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let gateway
try {
  gateway = await import('../dist/gateway/core.js')
} catch {
  console.error('smoke: 无法加载 ../dist/gateway/core.js — 请先 `npm run build`')
  process.exit(1)
}
const { normalizeConfig, startGateway } = gateway

process.env.AGENTOS_SMOKE_KEY = 'sk-smoke'
const results = []
const check = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond })
  console.log(`  ${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const section = (s) => console.log(`\n— 场景 ${s}`)

/** 内嵌极简 mock 上游（非流式 JSON；容量满 → 429，failFirst → 503，hang → 延迟应答）。 */
function makeMock({ port = 0, capacity = 2, latencyMs = 5 }) {
  const st = { inFlight: 0, maxInFlight: 0, count429: 0, total: 0, failFirst: 0, always429: false, hangMs: 0 }
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/__stats') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...st }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      st.total++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-chat' }] }))
      return
    }
    // POST /v1/chat/completions
    st.total++
    req.resume()
    if (st.always429) {
      st.count429++
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.2' })
      res.end(JSON.stringify({ error: { message: 'mock rate 429' } }))
      return
    }
    if (st.failFirst > 0) {
      st.failFirst--
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'mock transient 503' } }))
      return
    }
    if (st.inFlight >= capacity) {
      st.count429++
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
      res.end(JSON.stringify({ error: { message: 'mock concurrency 429' } }))
      return
    }
    st.inFlight++
    st.maxInFlight = Math.max(st.maxInFlight, st.inFlight)
    req.on('end', () => {
      setTimeout(() => {
        st.inFlight--
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }))
      }, st.hangMs > 0 ? st.hangMs : latencyMs)
    })
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, st, port: server.address().port }))
  })
}

async function makeGateway(mock, overrides = {}) {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-smoke-'))
  const cfg = normalizeConfig({
    port: 20000 + Math.floor(Math.random() * 20000),
    upstreams: { mock: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'AGENTOS_SMOKE_KEY' } },
    gateway: { concurrency: 2, admissionTimeoutMs: 60000, deadlineMs: 600000 },
    retry: { gate1MaxAttempts: 2, maxTotalAttempts: 6, absorb429Max: 2 },
    adminToken: 'smoke-admin-token',
    logDir,
    ...overrides,
  })
  const gw = await startGateway(cfg)
  assert.equal(gw.mode, 'primary', 'gateway should listen')
  return { gw, cfg }
}

const chatBody = JSON.stringify({ model: 'mock-chat', stream: false, messages: [{ role: 'user', content: 'hi' }] })

async function postChat(port, body = chatBody, headers = {}) {
  return fetch(`http://127.0.0.1:${port}/mock/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
}

const mockStats = async (mock) => (await fetch(`http://127.0.0.1:${mock.port}/__stats`)).json()
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ================= 场景 =================
const cleanup = []

try {
  // ---- A 排队与在途上限 ----
  section('A：fanout 6 × capacity 2')
  {
    const mock = await makeMock({})
    const { gw } = await makeGateway(mock)
    cleanup.push(() => mock.server.close(), () => gw.close())
    // 0.6.0 起去重窗口默认 on（§29.4-14）：同指纹非流式在途请求会被合并——
    // 场景 A 验证的是排队准入（fanout 6 × capacity 2），请求体逐条唯一化。
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      postChat(gw.port, JSON.stringify({ model: 'mock-chat', stream: false, messages: [{ role: 'user', content: `hi-${i}` }] }))))
    check('A1 全部 200', rs.every((r) => r.status === 200), `statuses=${rs.map((r) => r.status).join(',')}`)
    const bodies = await Promise.all(rs.map((r) => r.json()))
    check('A2 响应体完整', bodies.every((b) => b?.choices?.[0]?.message?.content === 'ok'))
    const ms = await mockStats(mock)
    check('A3 mock 在途峰值 ≤ 2', ms.maxInFlight <= 2, `maxInFlight=${ms.maxInFlight}`)
    check('A4 mock 429 = 0（排队消化）', ms.count429 === 0, `count429=${ms.count429}`)
    const stats = await (await fetch(`http://127.0.0.1:${gw.port}/scheduler/stats`, { headers: { authorization: 'Bearer smoke-admin-token' } })).json()
    check('A5 网关调度统计在案', stats?.scheduler?.upstreams?.mock?.stats?.admitted === 6, `admitted=${stats?.scheduler?.upstreams?.mock?.stats?.admitted}`)
  }

  // ---- B Gate1 透明重试 ----
  section('B：上游首试 503 → 客户端零感知')
  {
    const mock = await makeMock({})
    const { gw } = await makeGateway(mock)
    cleanup.push(() => mock.server.close(), () => gw.close())
    mock.st.failFirst = 1
    const r = await postChat(gw.port)
    check('B1 客户端 200', r.status === 200, `status=${r.status}`)
    const b = await r.json()
    check('B2 客户端拿到完整响应', b?.choices?.[0]?.message?.content === 'ok')
    const ms = await mockStats(mock)
    check('B3 上游恰收 2 次（1 失败 + 1 成功）', ms.total === 2, `total=${ms.total}`)
  }

  // ---- C 429 吸收 / 透传 ----
  section('C：恒 429 → 吸收 2 次后透传')
  {
    const mock = await makeMock({})
    // §19 三态协调（v0.9.0）：吸收预算耗尽后改按重入队水位裁决——需「重入队即满
    // 水位」才能落到透传档 → gateway.queueMax=1（p2b-notes §3 拍板；TS 配置面键
    // gateway.queueMax，缺省 64 行为不变）。既有断言形态不变。
    const { gw } = await makeGateway(mock, {
      gateway: { concurrency: 2, admissionTimeoutMs: 60000, deadlineMs: 600000, queueMax: 1 },
    })
    cleanup.push(() => mock.server.close(), () => gw.close())
    mock.st.always429 = true
    const r = await postChat(gw.port)
    check('C1 客户端最终收到 429', r.status === 429, `status=${r.status}`)
    check('C2 Retry-After 在场', typeof r.headers.get('retry-after') === 'string', `ra=${r.headers.get('retry-after')}`)
    const ms = await mockStats(mock)
    // 0.2.2 起 forwardWithRetry 对 429 立即返回（§5.13），上游实收 =
    // 1 次原始 + 2 轮吸收重排队 = 3；第 3 次 429 时预算耗尽 + 水位 (0+1)/1 满格
    // → 透传（§19 passthrough）。透传时机由 C1/C2 保证。
    check('C3 吸收循环确有重触达上游（≥3 次）', ms.total >= 3, `total=${ms.total}`)
    check('C4 透传 429 未伪造网关码头', r.headers.get('x-agentos-mode') === null && r.headers.get('x-agentos-error') === null)
  }

  // ---- D 准入超时 + watchdog ----
  section('D：sem=1 + hang → QUEUE_TIMEOUT / WATCHDOG')
  {
    const mock = await makeMock({})
    const { gw } = await makeGateway(mock, { gateway: { concurrency: 1, admissionTimeoutMs: 400, deadlineMs: 600000 } })
    cleanup.push(() => mock.server.close(), () => gw.close())
    // 高-2 批后排队者由调度核 watchdog 收（队首豁免窗 = 准入预算 +1000ms ≈1.55s）——
    // hang 须显著长于豁免窗，否则 slot 在击杀前释放、第二请求照常放行（原 1.5s 恰卡界）。
    mock.st.hangMs = 4000
    const r1 = postChat(gw.port) // 占住唯一 slot（hang 4s）
    await wait(150) // 等 r1 拿到 slot
    const r2 = await postChat(gw.port)
    check('D1 第二请求 503 QUEUE_TIMEOUT', r2.status === 503, `status=${r2.status}`)
    check('D2 机器可读码头', r2.headers.get('x-agentos-error') === 'QUEUE_TIMEOUT', `code=${r2.headers.get('x-agentos-error')}`)
    const b = await r2.json()
    check('D3 结构化 body（error.code）', b?.error?.code === 'QUEUE_TIMEOUT')
    const r1res = await r1
    check('D4 第一请求正常完成（原子性：hang 不被抢占）', r1res.status === 200)
  }
  {
    const mock = await makeMock({})
    const { gw } = await makeGateway(mock, { gateway: { concurrency: 2, admissionTimeoutMs: 100, deadlineMs: 300 } })
    cleanup.push(() => mock.server.close(), () => gw.close())
    mock.st.hangMs = 1500
    const r = await postChat(gw.port)
    check('D5 短 deadline → 504 WATCHDOG 码头', r.status === 504 && r.headers.get('x-agentos-error') === 'WATCHDOG', `status=${r.status} code=${r.headers.get('x-agentos-error')}`)
    const b = await r.json()
    check('D6 WATCHDOG 结构化 body', b?.error?.code === 'WATCHDOG')
  }

  // ---- E 未知端点直通 ----
  section('E：/v1/models 直通')
  {
    const mock = await makeMock({})
    const { gw } = await makeGateway(mock, { gateway: { concurrency: 2, admissionTimeoutMs: 60000, deadlineMs: 600000 } })
    cleanup.push(() => mock.server.close(), () => gw.close())
    mock.st.hangMs = 800
    const h1 = postChat(gw.port)
    const h2 = postChat(gw.port) // 占满 2 个 slot
    await wait(100)
    const t0 = Date.now()
    const r = await fetch(`http://127.0.0.1:${gw.port}/mock/v1/models`)
    const body = await r.json()
    check('E1 直通 200 即时返回（slot 满也不排队）', r.status === 200 && Date.now() - t0 < 500, `ms=${Date.now() - t0}`)
    check('E2 直通内容正确', body?.data?.[0]?.id === 'mock-chat')
    check('E3 直通不受调度影响', Date.now() - t0 < 500)
    const [x1, x2] = await Promise.all([h1, h2])
    check('E4 被占 slot 的调度请求照常完成', x1.status === 200 && x2.status === 200)
    mock.st.hangMs = 0
  }

  // ---- F drain ----
  section('F：排水期新请求 503 DRAIN')
  {
    const mock = await makeMock({})
    const { gw } = await makeGateway(mock)
    cleanup.push(() => mock.server.close(), () => gw.close())
    mock.st.hangMs = 900
    const hanging = postChat(gw.port) // 占住在途，排水窗保持打开
    await wait(150)
    const noAuth = await fetch(`http://127.0.0.1:${gw.port}/drain`, { method: 'POST' })
    check('F0 无 Bearer 的 drain 被拒（§12.3-7）', noAuth.status === 401 || noAuth.status === 403, `status=${noAuth.status}`)
    const r = await fetch(`http://127.0.0.1:${gw.port}/drain`, {
      method: 'POST', headers: { authorization: 'Bearer smoke-admin-token' },
    })
    check('F1 drain 接受 202', r.status === 202, `status=${r.status}`)
    const r3 = await postChat(gw.port)
    check('F2 排水期新请求 DRAIN 503', r3.status === 503 && r3.headers.get('x-agentos-error') === 'DRAIN', `status=${r3.status} code=${r3.headers.get('x-agentos-error')}`)
    const rh = await hanging
    check('F3 在途原语跑完才关流', rh.status === 200)
    mock.st.hangMs = 0
  }

  // ---- G 单例（§5.9） ----
  section('G：第二实例转 client 模式')
  {
    const mock = await makeMock({})
    const first = await makeGateway(mock)
    cleanup.push(() => mock.server.close(), () => first.gw.close())
    const health = await (await fetch(`http://127.0.0.1:${first.gw.port}/__agentos/health`)).json()
    check('G1 health 报本方案网关', health?.plugin === 'dsh-plugin-agentos' && health?.ok === true)
    const second = await startGateway(normalizeConfig({
      port: first.gw.port,
      upstreams: { mock: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'AGENTOS_SMOKE_KEY' } },
      adminToken: 'smoke-admin-token',
    }))
    cleanup.push(() => second.close())
    check('G2 第二实例转 client 模式（不 +1 换端口）', second.mode === 'client' && second.port === first.gw.port, `mode=${second.mode} port=${second.port}`)
    const r = await postChat(first.gw.port)
    check('G3 主实例继续正常服务', r.status === 200)
  }
} finally {
  for (const fn of cleanup.reverse()) {
    try { await fn() } catch { /* 冒烟收尾尽力而为 */ }
  }
}

const failed = results.filter((r) => !r.pass)
console.log(`\nsmoke: ${results.length - failed.length}/${results.length} 通过 ${failed.length === 0 ? '✅' : '❌'}`)
if (failed.length > 0) {
  console.log('失败项：', failed.map((f) => f.name).join(' | '))
  process.exit(1)
}
process.exit(0)
