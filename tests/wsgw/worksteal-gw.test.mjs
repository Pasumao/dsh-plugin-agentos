/**
 * tests/wsgw/worksteal-gw.test.mjs — work-steal 网关侧真实改派端到端
 * （DESIGN.md §5.8.2「异步对称性保护」+ §5.8.3 六守卫的网关接线验收）。
 *
 * 验证路径：runScheduled 池路由 → canSteal 六守卫 → acquireBorrow → 改派
 * effectiveAlias → 转发落 big 成员（以 mock 自报收到的请求为准）→ 离场还额度。
 * 全程断言：不写绑定（affinity.pools.big.bindings 恒 0）、不计迁移
 * （cache_migrate 恒 0）、审计 work_steal / work_steal_skip 形状。
 *
 * 拓扑（每用例自起）：little 池 1 成员（sem=1，由 gateway.concurrency 决定，
 * Unit 初始 sem=concurrency）+ big 池 2 成员（C_big=2 ⇒ 借用上限
 * max(1, floor(0.25×2))=1）。端口全随机（port: 0，严禁 8391/9001）。
 * P3-16 增补：mixedCase 拓扑（Little-One/Big-One/Big-Two）——pool 侧成员 id 恒
 * 小写归一，work-steal / escalate 两路对 cfg.upstreams 的裸查在混合大小写别名下
 * 静默 no-op；回映射（upstreamKeyOfMember）后改派/升级真实生效，审计 from/to
 * 记实键（大小写保持），applyEscalation 记账照旧（池表内部 toLowerCase）。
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
const TEST_KEY = process.env.DS_KEY

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 上游假服务：记录收到的 {path, method, auth, marker}（marker = 请求体首条
 * message.content，供「以 mock 自报为准」归因）；按 marker 序号回放状态码/延迟。
 */
async function startFakeUpstream(name, { delayMs = 0, plan = {} } = {}) {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let marker = ''
      try { marker = JSON.parse(body)?.messages?.[0]?.content ?? '' } catch { /* 非 JSON body 容忍 */ }
      const seq = seen.filter((s) => s.marker === marker).length
      const rule = plan[marker]?.[seq] ?? { status: 200, delay: delayMs }
      seen.push({ path: req.url, method: req.method, auth: req.headers.authorization, marker })
      setTimeout(() => {
        res.writeHead(rule.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `ok:${name}:${marker}` } }],
          usage: { total_tokens: 1 },
        }))
      }, rule.delay)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const close = async () => {
    server.closeIdleConnections?.()
    await new Promise((r) => server.close(() => r()))
    server.closeAllConnections?.()
  }
  return { name, port: server.address().port, seen, close }
}

/** 每用例自起一套：3 个 mock upstream + 随机端口网关 + 审计/统计读取面。
 * distinctKeys：每 upstream 独立 apiKeyEnv（KEY_<NAME>）——验证「key 发给了
 * 正确的 baseUrl」（AG-3）；little1Plan / gate1MaxAttempts：escalate 用例定制。
 * mixedCase（P3-16）：upstream 别名混合大小写（Little-One/Big-One/Big-Two）——
 * pool 侧成员 id 恒小写归一，回映射（upstreamKeyOfMember）缺位时 work-steal/
 * escalate 裸查静默 no-op 的回归拓扑。 */
async function startEnv({ littleDelayMs = 300, big1DelayMs = 80, big2DelayMs = 0, big1Plan = {}, little1Plan = {}, distinctKeys = false, gate1MaxAttempts = 1, mixedCase = false } = {}) {
  const idOf = (n) => (mixedCase
    ? { little1: 'Little-One', big1: 'Big-One', big2: 'Big-Two' }[n]
    : n)
  const little1 = await startFakeUpstream('little1', { delayMs: littleDelayMs, plan: little1Plan })
  const big1 = await startFakeUpstream('big1', { delayMs: big1DelayMs, plan: big1Plan })
  const big2 = await startFakeUpstream('big2', { delayMs: big2DelayMs })
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-wsgw-'))
  if (distinctKeys) {
    for (const n of ['little1', 'big1', 'big2']) process.env[`KEY_${n.toUpperCase()}`] ??= `key-${n}`
  }
  const envOf = (name) => (distinctKeys ? `KEY_${name.toUpperCase()}` : 'DS_KEY')
  const gw = await startGateway(normalizeConfig({
    port: 0, // 随机端口（从返回的 started.port 取实际值）
    adminToken: 'wsgw-test-admin',
    logDir,
    rpm: null, // 停用令牌桶：排队语义全部由 sem/queue 驱动，排除桶节奏噪声
    upstreams: {
      [idOf('little1')]: { baseUrl: `http://127.0.0.1:${little1.port}`, apiKeyEnv: envOf('little1') },
      [idOf('big1')]: { baseUrl: `http://127.0.0.1:${big1.port}`, apiKeyEnv: envOf('big1') },
      [idOf('big2')]: { baseUrl: `http://127.0.0.1:${big2.port}`, apiKeyEnv: envOf('big2') },
    },
    pools: {
      little: { members: [idOf('little1')], class: 'little' },
      big: { members: [idOf('big1'), idOf('big2')], class: 'big' },
    },
    gateway: { mode: 'enforce', concurrency: 1, admissionTimeoutMs: 5000, deadlineMs: 15000, drainMs: 2000 },
    retry: { gate1MaxAttempts, maxTotalAttempts: Math.max(2, gate1MaxAttempts + 1), absorb429Max: 2 },
  }))
  const base = `http://127.0.0.1:${gw.port}`
  const call = (alias, marker, opts = {}) => fetch(`${base}/${idOf(alias)}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(opts.pool ? { 'x-agentos-pool': 'little' } : {}),
      ...(opts.batch ? { 'x-agentos-priority': 'batch' } : {}),
      ...(opts.qt ? { 'x-agentos-quality-tolerant': '1' } : {}),
    },
    body: JSON.stringify({ messages: [{ role: 'user', content: marker }] }),
  })
  const stats = async () => await (await fetch(`${base}/scheduler/stats`)).json()
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await gw.close()
    await little1.close()
    await big1.close()
    await big2.close()
  }
  const audit = async () => {
    const raw = await readFile(join(logDir, 'scheduler.ndjson'), 'utf8')
    return raw.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
  }
  const cleanup = async () => { await rm(logDir, { recursive: true, force: true }) }
  return { gw, base, little1, big1, big2, call, stats, stop, audit, cleanup }
}

const contentOf = (res) => res.json().then((b) => b.choices[0].message.content)

test('work-steal a: little 拥堵 + batch+quality-tolerant → 真实改派到 big 成员（守卫①-⑥全过）', async () => {
  const env = await startEnv({ big1DelayMs: 80 })
  try {
    assert.notEqual(env.gw.port, 8391)
    assert.notEqual(env.gw.port, 9001)
    const r1 = env.call('little1', 'r1') // 慢在途 → busy(little1)=1
    await delay(60)
    const r2 = env.call('little1', 'r2') // 排队 → queue(little1)=1（守卫④ 拥堵证据：总队长≥总sem）
    await delay(60)
    const s1 = await env.call('little1', 's1', { pool: true, batch: true, qt: true }) // 守卫①②头 + 池路由
    assert.equal(s1.status, 200)
    assert.equal(await contentOf(s1), 'ok:big1:s1') // mock 自报：落在 big1
    assert.equal(env.little1.seen.some((s) => s.marker === 's1'), false) // little 未收到
    const big1Hits = env.big1.seen.filter((s) => s.marker === 's1')
    assert.equal(big1Hits.length, 1)
    assert.equal(big1Hits[0].path, '/v1/chat/completions')
    assert.equal(big1Hits[0].auth, `Bearer ${TEST_KEY}`) // 改派后按目标 upstream 重取 key
    assert.equal(env.big2.seen.length, 0) // 守卫⑤目标选取：big 池全员队空，取首个有空闲者 big1
    assert.equal((await r1).status, 200)
    assert.equal((await r2).status, 200)

    const st = await env.stats()
    assert.equal(st.affinity.cacheMigrate, 0) // steal 不计迁移
    assert.equal(st.affinity.pools.big.bindings, 0) // 不写绑定：big 池绑定表恒空
    assert.equal(st.affinity.pools.little.bindings, 1) // s1 的绑定仍留 little 池

    await env.stop()
    const events = await env.audit()
    const steals = events.filter((e) => e.event === 'work_steal')
    assert.equal(steals.length, 1)
    assert.equal(steals[0].from, 'little1')
    assert.equal(steals[0].to, 'big1')
    assert.equal(steals[0].pool, 'big')
    assert.equal(steals[0].borrowed, 0)
    assert.equal(steals[0].limit, 1) // max(1, floor(0.25 × C_big=2)) = 1（守卫⑥额度快照）
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
    assert.equal(events.some((e) => e.event === 'work_steal_skip'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('work-steal b: 借用上限=1 → 第二个 steal 请求不得改派（守卫⑥）', async () => {
  const env = await startEnv({ big1DelayMs: 250 }) // s1 借用后长时间在途，占住额度
  try {
    const r1 = env.call('little1', 'r1')
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = env.call('little1', 's1', { pool: true, batch: true, qt: true }) // 改派 big1，borrowed=1/1
    await delay(60)
    const s2 = await env.call('little1', 's2', { pool: true, batch: true, qt: true })
    // 守卫⑤目标存在（big2 空闲）但额度已尽（borrowed=1 ≥ limit=1）→ 不改派，走原路
    assert.equal(await contentOf(s2), 'ok:little1:s2')
    assert.equal(env.big2.seen.length, 0)
    assert.equal(env.little1.seen.some((s) => s.marker === 's2'), true)
    assert.equal(await contentOf(await s1), 'ok:big1:s1')
    assert.equal(env.big1.seen.filter((s) => s.marker === 's1').length, 1)
    assert.equal(env.big1.seen.some((s) => s.marker === 's2'), false)
    assert.equal((await r1).status, 200)
    assert.equal((await r2).status, 200)

    await env.stop()
    const events = await env.audit()
    assert.equal(events.filter((e) => e.event === 'work_steal').length, 1) // 只有 s1 改派
    const skips = events.filter((e) => e.event === 'work_steal_skip')
    assert.equal(skips.length, 1)
    assert.equal(skips[0].why, 'borrow-quota-exhausted') // 守卫⑥拒绝原因落审计
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('work-steal c: 占用请求离场还额度 → 新 steal 请求可再改派', async () => {
  const env = await startEnv({ big1DelayMs: 150 })
  try {
    const r1 = env.call('little1', 'r1')
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = await env.call('little1', 's1', { pool: true, batch: true, qt: true })
    assert.equal(await contentOf(s1), 'ok:big1:s1') // 第一次改派；s1 离场（drop）应已还额度
    await delay(50)
    const r3 = env.call('little1', 'r3') // 维持拥堵：r2 在途 + r3 排队
    await delay(60)
    const s2 = await env.call('little1', 's2', { pool: true, batch: true, qt: true })
    assert.equal(await contentOf(s2), 'ok:big1:s2') // 额度已归还 → 第二次改派成功
    assert.equal(env.big1.seen.filter((s) => s.marker === 's1').length, 1)
    assert.equal(env.big1.seen.filter((s) => s.marker === 's2').length, 1)
    assert.equal((await r1).status, 200)
    assert.equal((await r2).status, 200)
    assert.equal((await r3).status, 200)

    await env.stop()
    const events = await env.audit()
    const steals = events.filter((e) => e.event === 'work_steal')
    assert.equal(steals.length, 2) // 改派计数 1→2 = 额度确被归还的行为证据
    assert.equal(events.some((e) => e.event === 'work_steal_skip'), false)
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('work-steal d: 全程 cache_migrate=0 且 affinity 绑定数不变（steal 不写绑定）', async () => {
  const env = await startEnv({ big1DelayMs: 60 })
  try {
    // 第一轮：拥堵 + 同 body（marker 'dup'）的 steal 请求
    const r1 = env.call('little1', 'r1')
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = await env.call('little1', 'dup', { pool: true, batch: true, qt: true })
    assert.equal(await contentOf(s1), 'ok:big1:dup')
    const st1 = await env.stats()
    assert.equal(st1.affinity.cacheMigrate, 0)
    assert.equal(st1.affinity.pools.big.bindings, 0)
    assert.equal(st1.affinity.pools.little.bindings, 1)
    assert.equal(st1.affinity.pools.little.members.little1.bound, 1)
    assert.equal(st1.affinity.pools.big.members.big1.bound, 0)
    assert.equal(st1.affinity.pools.big.members.big2.bound, 0)

    // 第二轮：同 body（同绑定键）再 steal —— 绑定命中 little1 后改派，绑定不得移动
    await delay(30)
    const r3 = env.call('little1', 'r3') // 维持拥堵
    await delay(60)
    const s2 = await env.call('little1', 'dup', { pool: true, batch: true, qt: true })
    assert.equal(await contentOf(s2), 'ok:big1:dup')
    assert.equal((await r1).status, 200)
    assert.equal((await r2).status, 200)
    assert.equal((await r3).status, 200)

    const st2 = await env.stats()
    assert.equal(st2.affinity.cacheMigrate, 0) // 两轮 steal 全程零迁移
    assert.equal(st2.affinity.pools.big.bindings, 0) // big 池恒无绑定
    assert.equal(st2.affinity.pools.little.bindings, 1) // 绑定数不变（同键不新增、不搬家）
    assert.equal(st2.affinity.pools.little.members.little1.bound, 1)

    await env.stop()
    const events = await env.audit()
    assert.equal(events.filter((e) => e.event === 'work_steal').length, 2)
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('work-steal e: 缺 batch 头或缺 quality-tolerant 头 → 不改派（守卫①/②资格门）', async () => {
  const env = await startEnv({ littleDelayMs: 150 })
  try {
    // 子案 1：有 quality-tolerant、缺 batch 头
    const r1 = env.call('little1', 'r1')
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = await env.call('little1', 's1', { pool: true, qt: true })
    assert.equal(await contentOf(s1), 'ok:little1:s1') // 留在 little 排队执行
    // 子案 2：有 batch 头、缺 quality-tolerant 头
    const r3 = env.call('little1', 'r3')
    await delay(60)
    const r4 = env.call('little1', 'r4')
    await delay(60)
    const s2 = await env.call('little1', 's2', { pool: true, batch: true })
    assert.equal(await contentOf(s2), 'ok:little1:s2')
    for (const r of [r1, r2, r3, r4]) assert.equal((await r).status, 200)

    assert.equal(env.big1.seen.length, 0) // big 全程未收到任何请求
    assert.equal(env.big2.seen.length, 0)

    await env.stop()
    const events = await env.audit()
    assert.equal(events.some((e) => e.event === 'work_steal'), false)
    // 头资格门在 canSteal 之前拦截（缺头是常态请求，不产 skip 审计噪声）
    assert.equal(events.some((e) => e.event === 'work_steal_skip'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('work-steal f: big 池自己有排队 → 不改派（守卫⑤「全员队列空」整池否决）', async () => {
  const env = await startEnv({ littleDelayMs: 250, big1DelayMs: 300, big1Plan: { b2: [{ status: 200, delay: 30 }] } })
  try {
    const b1 = env.call('big1', 'b1') // 路径寻址占住 big1 → busy(big1)=1
    await delay(60)
    const b2 = env.call('big1', 'b2') // 在 big1 排队 → queue(big1)=1
    await delay(30)
    const r1 = env.call('little1', 'r1') // little 侧制造拥堵
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = await env.call('little1', 's1', { pool: true, batch: true, qt: true })
    // big1 队列非空 → 整池否决（big2 虽空闲也不救）；s1 留 little 执行
    assert.equal(await contentOf(s1), 'ok:little1:s1')
    assert.equal(env.big1.seen.filter((s) => s.marker === 's1').length, 0)
    assert.equal(env.big2.seen.length, 0)
    assert.equal(env.little1.seen.some((s) => s.marker === 's1'), true)
    assert.equal((await b1).status, 200)
    assert.equal((await b2).status, 200)
    assert.equal((await r1).status, 200)
    assert.equal((await r2).status, 200)

    await env.stop()
    const events = await env.audit()
    assert.equal(events.some((e) => e.event === 'work_steal'), false)
    const skips = events.filter((e) => e.event === 'work_steal_skip')
    assert.equal(skips.length, 1)
    assert.equal(skips[0].why, 'no-idle-big') // 守卫⑤拒绝原因落审计
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('work-steal g: borrowed 请求 429 吸收重试仍在 big 上、borrow 全程持有、结束后额度归还', async () => {
  // s1 在 big1 首次 429（无 Retry-After 头 → 并发域归因，sem=1 触底不动）、二次 200
  //（plan 规则整项替换默认延迟，二次 200 须显式 delay 40ms 以撑住借用持有窗口）
  const env = await startEnv({ littleDelayMs: 300, big1DelayMs: 40, big1Plan: { s1: [{ status: 429 }, { status: 200, delay: 40 }] } })
  try {
    const r1 = env.call('little1', 'r1')
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = env.call('little1', 's1', { pool: true, batch: true, qt: true }) // 改派 big1
    await delay(10)
    const s2 = await env.call('little1', 's2', { pool: true, batch: true, qt: true })
    // s1 的 429 吸收重排队留在 big1 上且额度复得持有（borrowed=1/1）→ s2 被守卫⑥拒绝
    assert.equal(await contentOf(s2), 'ok:little1:s2')
    assert.equal(env.big2.seen.length, 0)
    assert.equal(await contentOf(await s1), 'ok:big1:s1') // 重试交付仍来自 big1
    assert.equal(env.big1.seen.filter((s) => s.marker === 's1').length, 2) // 429 一次 + 200 一次，均在 big1
    assert.equal(env.little1.seen.some((s) => s.marker === 's1'), false)
    // 第二轮拥堵：s1 已离场（额度已还）→ s3 可再改派（busy=1 + queue=1 满足守卫④）
    await delay(40)
    const r3 = env.call('little1', 'r3')
    await delay(60)
    const r4 = env.call('little1', 'r4')
    await delay(60)
    const s3 = await env.call('little1', 's3', { pool: true, batch: true, qt: true })
    assert.equal(await contentOf(s3), 'ok:big1:s3')
    assert.equal((await r1).status, 200)
    assert.equal((await r2).status, 200)
    assert.equal((await r3).status, 200)
    assert.equal((await r4).status, 200)

    await env.stop()
    const events = await env.audit()
    const steals = events.filter((e) => e.event === 'work_steal')
    assert.equal(steals.length, 2) // s1 + s3：吸收生命周期结束后额度确已归还
    assert.equal(steals[0].to, 'big1')
    assert.equal(steals[1].to, 'big1')
    const skips = events.filter((e) => e.event === 'work_steal_skip')
    assert.equal(skips.length, 1) // s2：额度被 s1 的吸收生命周期持有
    assert.equal(skips[0].why, 'borrow-quota-exhausted')
    const absorbs = events.filter((e) => e.event === '429_ABSORB')
    assert.equal(absorbs.length, 1)
    assert.equal(absorbs[0].upstream, 'big1') // 吸收记账在被借成员上
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('AG-3 escalate: 5xx 升级后记账落在坑位实际持有的旧 alias、big 的 key 发给 big 的 baseUrl', async () => {
  // little1 对 e1 两发都 500（gate1=2 穷尽，返回形态）→ escalate → big1 200。
  // 修复前三重错位：① drop 在 tryEscalate 改写 effectiveAlias 之后 → release 记到
  // big1（little busy 永漏 1、big busy 计负）；② effectiveUpstream 不同步 → 下一轮
  // 转发把 big1 的 key 发给 little1 的 baseUrl（审计 upstream 也错记）。
  const env = await startEnv({
    distinctKeys: true,
    gate1MaxAttempts: 2,
    little1Plan: { e1: [{ status: 500 }, { status: 500 }] },
    big1DelayMs: 20,
  })
  try {
    // 池路由需先成立（多池下成员路径须带 x-agentos-pool 头，pickPool 才命中）——
    // 与 work-steal a-g 同口径；escalate 在池路由（routedPoolId）之上触发。
    const r = await env.call('little1', 'e1', { pool: true })
    assert.equal(r.status, 200)
    assert.equal(await contentOf(r), 'ok:big1:e1') // 升级后落在 big1 成员
    // key/baseUrl 一致性：little1 两发都是自己的 key；big1 一发是 big 的 key
    const littleHits = env.little1.seen.filter((s) => s.marker === 'e1')
    assert.equal(littleHits.length, 2, 'Gate1 两发都打 little1（修复前第二发改发 little 的 baseUrl 却带 big 的 key）')
    for (const h of littleHits) assert.equal(h.auth, 'Bearer key-little1')
    const bigHits = env.big1.seen.filter((s) => s.marker === 'e1')
    assert.equal(bigHits.length, 1)
    assert.equal(bigHits[0].auth, 'Bearer key-big1', '升级后 big 的 key 发给 big 的 baseUrl')

    const st = await env.stats()
    assert.equal(st.scheduler.upstreams.little1.busy, 0, 'little1 busy 归零（drop 先于 alias 切换，释放落在旧 alias）')
    assert.equal(st.scheduler.upstreams.big1.busy, 0, 'big1 busy 归零（修复前被错记 release → 计负）')
    assert.equal(st.affinity.pools.big.bindings, 1, '绑定随迁到 big 池（applyEscalation）')

    await env.stop()
    const events = await env.audit()
    const esc = events.filter((e) => e.event === 'escalate')
    assert.equal(esc.length, 1)
    assert.equal(esc[0].from, 'little1')
    assert.equal(esc[0].to, 'big1')
    const migrates = events.filter((e) => e.event === 'cache_migrate')
    assert.equal(migrates.length, 1) // 绑定随迁恰一次
    assert.equal(migrates[0].why, 'escalate')
    const reqLine = events.filter((e) => e.event === 'REQUEST' && e.outcome === 'ok')
    assert.equal(reqLine.length, 1)
    assert.equal(reqLine[0].upstream, 'big1', '终态 REQUEST 行记升级后的成员')
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

// ================= P3-16：混合大小写别名下 work-steal / escalate 不再静默 no-op =================

test('P3-16 work-steal 混合大小写别名：pool 小写成员 id 回映射实键，改派真实生效（修复前 target-unforwardable no-op）', async () => {
  // 拓扑 = 用例 a 同款（little 拥堵 + batch+quality-tolerant），仅别名换混合大小写。
  const env = await startEnv({ big1DelayMs: 80, mixedCase: true })
  try {
    const r1 = env.call('little1', 'r1')
    await delay(60)
    const r2 = env.call('little1', 'r2')
    await delay(60)
    const s1 = await env.call('little1', 's1', { pool: true, batch: true, qt: true })
    assert.equal(s1.status, 200)
    assert.equal(await contentOf(s1), 'ok:big1:s1', 'mock 自报：改派落在 Big-One（修复前留在 little 静默 no-op）')
    assert.equal(env.little1.seen.some((s) => s.marker === 's1'), false, 'little 未收到')
    assert.equal(env.big1.seen.filter((s) => s.marker === 's1').length, 1)
    assert.equal(env.big2.seen.length, 0, '目标选取仍取首个有空闲者（Big-One）')

    await env.stop()
    const events = await env.audit()
    const steals = events.filter((e) => e.event === 'work_steal')
    assert.equal(steals.length, 1)
    assert.equal(steals[0].from, 'Little-One', '审计 from 记 cfg.upstreams 实键（大小写保持）')
    assert.equal(steals[0].to, 'Big-One', '审计 to 记实键——不是 pool 侧小写 id')
    assert.equal(events.some((e) => e.event === 'work_steal_skip'), false, '修复前 skip why=target-unforwardable')
    assert.equal(events.some((e) => e.event === 'cache_migrate'), false)
  } finally {
    await env.stop()
    await env.cleanup()
  }
})

test('P3-16 escalate 混合大小写别名：Gate1 穷尽后升级到 Big-One（key/baseUrl 错位回归同锁）', async () => {
  const env = await startEnv({
    distinctKeys: true,
    gate1MaxAttempts: 2,
    little1Plan: { e1: [{ status: 500 }, { status: 500 }] },
    big1DelayMs: 20,
    mixedCase: true,
  })
  try {
    const r = await env.call('little1', 'e1', { pool: true })
    assert.equal(r.status, 200)
    assert.equal(await contentOf(r), 'ok:big1:e1', '升级后落在 Big-One 成员（修复前 escalate 静默 no-op 直接失败）')
    const littleHits = env.little1.seen.filter((s) => s.marker === 'e1')
    assert.equal(littleHits.length, 2, 'Gate1 两发都打 Little-One')
    for (const h of littleHits) assert.equal(h.auth, 'Bearer key-little1')
    const bigHits = env.big1.seen.filter((s) => s.marker === 'e1')
    assert.equal(bigHits.length, 1)
    assert.equal(bigHits[0].auth, 'Bearer key-big1', '升级后 Big-One 的 key 发给 Big-One 的 baseUrl')

    await env.stop()
    const events = await env.audit()
    const esc = events.filter((e) => e.event === 'escalate')
    assert.equal(esc.length, 1)
    assert.equal(esc[0].from, 'Little-One', '审计 from/to 记实键（大小写保持）')
    assert.equal(esc[0].to, 'Big-One')
    const migrates = events.filter((e) => e.event === 'cache_migrate')
    assert.equal(migrates.length, 1, '绑定随迁恰一次（applyEscalation 大小写不敏感记账）')
    assert.equal(migrates[0].why, 'escalate')
    const reqLine = events.filter((e) => e.event === 'REQUEST' && e.outcome === 'ok')
    assert.equal(reqLine.length, 1)
    assert.equal(reqLine[0].upstream, 'Big-One', '终态 REQUEST 行记实键')
  } finally {
    await env.stop()
    await env.cleanup()
  }
})
