/**
 * sse-pipe.test.mjs — 高-1 专项批（流式透传红线）单测：
 *   1. SSE 首字节提前可见（可测化注入 onChunk：首块在 forwardOnce resolve 前透出）
 *   2. SSE 逐块透传顺序保序
 *   3. maxResponseBytes 超限 KILLED_OVERSIZE——SSE 路径（已透出部分 + 流内中止帧）
 *   4. maxResponseBytes 超限 KILLED_OVERSIZE——缓冲路径（非 SSE，直接错误帧口径）
 *   5. 非 SSE 行为零变化主断言（onChunk 恒不回调 / 不传 onChunk 结果逐位一致）
 *   6. piped 中途断流 → Gate2 PRIMITIVE_BROKEN 单帧终态（retryable=false）
 *   7. normalizeConfig gateway.maxResponseBytes 缺省/合法/非法响亮忽略
 *
 * 零网络外部依赖：全部打本进程内 127.0.0.1 http server。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { forwardOnce } from '../../dist/kernel/proxy.js'
import { normalizeConfig } from '../../dist/gateway/core.js'

/** 起一个一次性 http server，返回 { port, close }。handler 收 (req,res)。 */
async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) }
}

function fwd(port, extra = {}) {
  return forwardOnce({
    upstream: { baseUrl: `http://127.0.0.1:${port}`, apiKeyEnv: 'UNUSED' },
    apiKey: 'k',
    method: 'POST',
    targetUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from('{}'),
    deadlineMs: 5000,
    ...extra,
  })
}

const SSE_HEAD = { 'content-type': 'text/event-stream' }

test('SSE 首字节提前可见 + 逐块透传顺序（onChunk 注入）', async () => {
  const c1 = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
  const c2 = 'data: {"choices":[{"delta":{"content":"b"}},{"finish_reason":"stop"}]}\n\n'
  const srv = await startServer((req, res) => {
    res.writeHead(200, SSE_HEAD)
    res.write(c1)
    setTimeout(() => { res.write(c2); res.end() }, 250)
  })
  try {
    let resolved = false
    const seen = [] // { chunk, resolvedAtCall }
    const p = fwd(srv.port, {
      onChunk: (chunk) => { seen.push({ chunk: chunk.toString('utf8'), resolved: resolved }) },
    })
    const probe = p.then(() => { resolved = true })
    // 首块在 resolve 前就必须可见：250ms 后第二块才到，resolve 更晚。
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(seen.length, 1, '首块应在 80ms 内（远早于第二块/resolve）经 onChunk 透出')
    assert.equal(seen[0].resolved, false, 'onChunk 首块回调时 forwardOnce 尚未 resolve（首字节提前可见）')
    const r = await p
    await probe
    assert.deepEqual(seen.map((s) => s.chunk), [c1, c2], '逐块透传保序')
    assert.equal(r.status, 200)
    assert.equal(r.piped, true)
    assert.equal(r.retryable, false)
    assert.equal(r.isSse, true)
    assert.equal(r.body.length, 0, 'pipe 形态不落内存（body 恒空）')
    assert.ok(r.tap.bytes >= Buffer.byteLength(c1) + Buffer.byteLength(c2), 'tap 字节账齐全')
  } finally { await srv.close() }
})

test('SSE 超限 KILLED_OVERSIZE：已透出部分 + 流内中止帧，retryable=false', async () => {
  const chunk = 'data: {"d":"x"}\n\n' // 17B < 40 上限，保证先透出再超限
  const srv = await startServer((req, res) => {
    res.writeHead(200, SSE_HEAD)
    res.write(chunk)
    setTimeout(() => { res.write(chunk); res.write(chunk) }, 60) // 累计 > maxResponseBytes=40
    setTimeout(() => res.end(), 200)
  })
  try {
    const seen = []
    const r = await fwd(srv.port, {
      maxResponseBytes: 40,
      onChunk: (c) => { seen.push(c.toString('utf8')) },
    })
    assert.equal(r.oversize, true)
    assert.equal(r.piped, true)
    assert.equal(r.errorCode, 'KILLED_OVERSIZE')
    assert.equal(r.retryable, false, '资源保护击杀不可重试（重试必再超限）')
    const tail = seen.slice(-1)[0] ?? ''
    assert.ok(tail.includes('KILLED_OVERSIZE'), '流内中止帧带契约码')
    assert.ok(tail.includes('data: [DONE]'), '中止帧以 [DONE] 收口')
    assert.equal(seen[0], chunk, '超限前已透出的块原样保留')
    assert.ok(r.tap.bytes >= Buffer.byteLength(chunk) * 2, '已透出字节入 tap 账（超限拒收块不计入）')
  } finally { await srv.close() }
})

test('缓冲路径超限 KILLED_OVERSIZE：非 SSE，直接错误帧口径', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ big: 'x'.repeat(4096) }))
  })
  try {
    let chunkCalls = 0
    const r = await fwd(srv.port, {
      maxResponseBytes: 16,
      onChunk: () => { chunkCalls++ },
    })
    assert.equal(chunkCalls, 0, '非 SSE 恒不走 pipe 回调')
    assert.equal(r.oversize, true)
    assert.equal(r.errorCode, 'KILLED_OVERSIZE')
    assert.equal(r.piped, undefined)
    assert.equal(r.retryable, false)
    assert.equal(r.body.length, 0, '超限体不交付（协调器出契约错误帧）')
  } finally { await srv.close() }
})

test('非 SSE 行为零变化主断言：不传 onChunk / 传 onChunk 结果一致，全量缓冲', async () => {
  const body = JSON.stringify({ id: 'x', usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } })
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  try {
    const plain = await fwd(srv.port)
    let chunkCalls = 0
    const withCb = await fwd(srv.port, { onChunk: () => { chunkCalls++ }, maxResponseBytes: 1_000_000 })
    assert.equal(chunkCalls, 0, 'JSON 响应绝不触发 onChunk（旧行为逐位不变）')
    assert.equal(plain.body.toString('utf8'), body)
    assert.equal(withCb.body.toString('utf8'), body)
    assert.equal(withCb.piped, undefined)
    assert.equal(withCb.errorCode ?? null, null)
    assert.equal(withCb.retryable, false)
    assert.equal(withCb.usagePresent, true, 'B4 非流式 usage 旁路不受影响')
    assert.equal(withCb.canonical?.output, 5)
  } finally { await srv.close() }
})

test('piped SSE 中途断流：Gate2 PRIMITIVE_BROKEN 单帧终态，retryable=false', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, SSE_HEAD)
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')
    setTimeout(() => { res.socket.destroy() }, 50) // 上游中途断流
  })
  try {
    const seen = []
    const r = await fwd(srv.port, { onChunk: (c) => { seen.push(c.toString('utf8')) } })
    assert.equal(r.piped, true)
    assert.equal(r.errorCode, 'PRIMITIVE_BROKEN')
    assert.equal(r.retryable, false, '已 pipe 不可重试（客户端已见部分响应）')
    const tail = seen.slice(-1)[0] ?? ''
    assert.ok(tail.includes('PRIMITIVE_BROKEN'), 'Gate2 单帧终态附流内')
    assert.ok(tail.includes('data: [DONE]'))
  } finally { await srv.close() }
})

test('normalizeConfig gateway.maxResponseBytes：缺省 50MB / 合法收整 / 非法响亮忽略回缺省', () => {
  const d = normalizeConfig({})
  assert.equal(d.gateway.maxResponseBytes, 52_428_800, '缺省 50MB（§15-7 口径）')
  const v = normalizeConfig({ gateway: { maxResponseBytes: 1024.9 } })
  assert.equal(v.gateway.maxResponseBytes, 1024, '正有限数收整')
  for (const bad of [0, -5, 'big', Number.NaN, Infinity, null]) {
    const c = normalizeConfig({ gateway: { maxResponseBytes: bad } })
    assert.equal(c.gateway.maxResponseBytes, 52_428_800, `非法值(${String(bad)})回缺省不拒启`)
  }
})
