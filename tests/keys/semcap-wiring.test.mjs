/**
 * tests/keys/semcap-wiring.test.mjs — §29.4-15 sem 封顶接线守卫（v0.15.1 回归锁定）
 *
 * 背景（2026-10-31 真机实锤）：gateway 旧接线对每个 upstream 无条件
 * `setSemCap(alias, () => kp.activeCount())`，而单 key upstream 的 activeCount()
 * 恒返 1 ⇒ enforce 态 `effectiveSemLimit = min(concurrency, 1) = 1`，整网关任意
 * 时刻在途 ≤1——「10 子代理全挤一个 API」的真根因（面板「只有一个核心」、
 * 36 请求 44% 失败、排队中位 14s；v0.14.3–v0.15.0 三轮修复均未触及此层）。
 *
 * v0.15.1 修法：接线加 `keys.length > 1` 守卫——
 *   用例 1：单 key + enforce + concurrency=4 ⇒ 不封顶，4 并发请求在途 ≥3
 *          （旧代码下恒 =1，本用例即 bug 回归探针）；
 *   用例 2：双 key + enforce + concurrency=4 ⇒ 封顶语义保留，在途恒 =2
 *          （cap = activeCount() = 2）；
 *   用例 3：单 key + shadow ⇒ 本就不封顶（shadow 纯代理，busy 上限 = 无 sem），
 *          4 并发在途 ≥3——锁定 shadow 分支行为不被守卫误伤。
 *
 * 判据口径：以 mock 上游自记的最大同时在适数为准（真实端到端，不经任何
 * stats 形状中转）。拓扑：每用例自起 1 个 mock upstream + 随机端口网关
 * （port: 0，严禁 8391/9001）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'

// §14.2 key 纪律：env 缺失时 upstream 拒绝启用（503）——测试自备 key。
process.env.DS_KEY ??= 'test-key'
process.env.DS_KEY2 ??= 'test-key-2'

/**
 * 上游假服务：记录最大同时在途回合数（maxInFlight）；每请求固定延迟后回 200
 * JSON（非流式，Gate2 全量提交路径）。entries 里 marker 仅供排障，不参与断言。
 */
async function startCountingUpstream({ delayMs = 300 } = {}) {
  let cur = 0
  let max = 0
  let total = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      total++
      cur++
      if (cur > max) max = cur
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { total_tokens: 1 },
        }))
        cur--
      }, delayMs)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const close = async () => {
    server.closeIdleConnections?.()
    await new Promise((r) => server.close(() => r()))
    server.closeAllConnections?.()
  }
  return { port: server.address().port, close, snapshot: () => ({ max, total }) }
}

/** 每用例自起一套：1 个 mock upstream + 随机端口网关（keyShape 决定单/双 key 接线）。 */
async function startEnv({ keyShape, mode = 'enforce', concurrency = 4 } = {}) {
  const up = await startCountingUpstream()
  const upstreams = keyShape === 'multi'
    ? { u1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnvs: ['DS_KEY', 'DS_KEY2'] } }
    : { u1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnv: 'DS_KEY' } }
  const gw = await startGateway(normalizeConfig({
    port: 0, // 随机端口
    rpm: null, // 停用令牌桶：只测 sem 语义，排除桶节奏噪声
    upstreams,
    gateway: {
      mode,
      concurrency,
      admissionTimeoutMs: 5000,
      queueHardCapMs: 15000,
      watchdogMs: 15000,
      drainMs: 2000,
    },
    retry: { gate1MaxAttempts: 1, maxTotalAttempts: 2, absorb429Max: 2 },
  }))
  const base = `http://127.0.0.1:${gw.port}`
  const call = (marker) => fetch(`${base}/u1/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: marker }] }),
  })
  const stop = async () => {
    await gw.close()
    await up.close()
  }
  return { gw, base, up, call, stop }
}

test('semcap-wiring ①: 单 key + enforce + concurrency=4 → 不封顶，在途 ≥3（v0.15.1 bug 回归探针）', async () => {
  const env = await startEnv({ keyShape: 'single' })
  try {
    assert.notEqual(env.gw.port, 8391)
    assert.notEqual(env.gw.port, 9001)
    // 4 并发同时打：无封顶 ⇒ 全部立即派发；旧代码（无条件 setSemCap）下
    // effectiveSemLimit=1 ⇒ maxInFlight 恒 1。
    const rs = await Promise.all([
      env.call('m1'), env.call('m2'), env.call('m3'), env.call('m4'),
    ])
    for (const r of rs) {
      assert.equal(r.status, 200)
      await r.json() // 排干连接体
    }
    const { max, total } = env.up.snapshot()
    assert.equal(total, 4) // 全部到达上游（无 503/重试改道）
    assert.ok(max >= 3, `单 key 不封顶：期望在途 ≥3，实测 ${max}（=1 即旧 bug 复发）`)
  } finally {
    await env.stop()
  }
})

test('semcap-wiring ②: 双 key + enforce + concurrency=4 → 封顶语义保留，在途恒 =2（cap=activeCount）', async () => {
  const env = await startEnv({ keyShape: 'multi' })
  try {
    const rs = await Promise.all([
      env.call('k1'), env.call('k2'), env.call('k3'), env.call('k4'),
    ])
    for (const r of rs) {
      assert.equal(r.status, 200)
      await r.json()
    }
    const { max, total } = env.up.snapshot()
    assert.equal(total, 4)
    // cap = activeCount() = 2（两 key 均 active）：min(concurrency=4, 2) = 2。
    assert.equal(max, 2, `双 key 封顶：期望在途恰 =2，实测 ${max}`)
  } finally {
    await env.stop()
  }
})

test('semcap-wiring ③: 单 key + shadow → 本就不封顶（shadow 纯代理），在途 ≥3 不被守卫误伤', async () => {
  const env = await startEnv({ keyShape: 'single', mode: 'shadow' })
  try {
    const rs = await Promise.all([
      env.call('s1'), env.call('s2'), env.call('s3'), env.call('s4'),
    ])
    for (const r of rs) {
      assert.equal(r.status, 200)
      await r.json()
    }
    const { max, total } = env.up.snapshot()
    assert.equal(total, 4)
    assert.ok(max >= 3, `shadow 不封顶：期望在途 ≥3，实测 ${max}`)
  } finally {
    await env.stop()
  }
})

test('semcap-wiring ④: 单 key + enforce + 低并发=2 → 在途恰 =2（回落 unit.semLimit 语义自洽）', async () => {
  // 守卫后单 key 走 unit.semLimit()=concurrency：本用例证明回落口径就是配置并发，
  // 而非「无界放行」——concurrency=2 时 4 请求在途恰 =2。
  const env = await startEnv({ keyShape: 'single', concurrency: 2 })
  try {
    const rs = await Promise.all([
      env.call('n1'), env.call('n2'), env.call('n3'), env.call('n4'),
    ])
    for (const r of rs) {
      assert.equal(r.status, 200)
      await r.json()
    }
    const { max, total } = env.up.snapshot()
    assert.equal(total, 4)
    assert.equal(max, 2, `回落 concurrency 口径：期望在途恰 =2，实测 ${max}`)
  } finally {
    await env.stop()
  }
})
