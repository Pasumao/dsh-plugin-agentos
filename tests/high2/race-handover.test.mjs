/**
 * race-handover.test.mjs — 高-2 专项批：准入超时裁决交还调度核 端到端
 * （设计书 §5.2/§5.12/§6.1 + 设计说明.md v0.10.0 审计高-2 + docs/e-gates.md 格 2）
 *
 * 覆盖四件（对应高-2 任务书验收面）：
 *   H2-a  race 交还裁决后 ADMISSION_TIMEOUT 客户端可见：深队列成员自适应 deadline
 *         估计越 T1（queueHardCapMs）→ 调度核 watchdog 出 503 ADMISSION_TIMEOUT
 *         + Retry-After（§5.12 契约行恢复，E11 格 2 新判据）；审计 REQUEST 行
 *         outcome=ADMISSION_TIMEOUT 在场（identity 携带 = echo 记入同源）。
 *   H2-b  T2 在途看门狗新键 watchdogMs 可达：hang 上游 + 短 watchdogMs →
 *         504 WATCHDOG（detail 含 watchdogMs=… (T2)）；配置里无旧键。
 *   H2-c  双义键拆分兼容映射（normalizeConfig，机检/告警）：旧 gateway.deadlineMs
 *         同时映射 queueHardCapMs + watchdogMs；新键优先于旧键；queueHardCapMs <
 *         admissionTimeoutMs 拒启；旧键在场响亮告警（stderr warnConfig）。
 *   H2-d  指纹回声记入经集成路径真实生效：QUEUE_TIMEOUT（调度核 timeout 路径，
 *         不再是网关 race）记 echo 后，同身份 batch 重发提级 normal、越过先入队
 *         的 batch 先放行（identityDispatch 快照核对）。
 *
 * 全部真计时器端到端（进程内 mock 上游 + 随机端口网关，零外部网络零 8391/9001）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'

process.env.DS_KEY ??= 'test-key'

// ---------- 可保持（hold/release）mock 上游 ----------

async function startHoldMock() {
  const st = { total: 0, held: [] }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const u = new URL(req.url, 'http://x')
      if (u.pathname === '/__release') {
        for (const r of st.held.splice(0)) {
          r.writeHead(200, { 'content-type': 'application/json' })
          r.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
        }
        res.writeHead(200)
        res.end('released')
        return
      }
      if (u.pathname === '/__stats') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ total: st.total }))
        return
      }
      st.total++
      st.held.push(res) // hold：直到 /__release 才应答
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    port,
    st,
    release: () => fetch(`http://127.0.0.1:${port}/__release`, { method: 'POST' }),
    close: async () => {
      for (const r of st.held.splice(0)) { try { r.destroy() } catch { /* 忽略 */ } }
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    },
  }
}

/** 每用例自起一套：hold mock + 随机端口网关 + 审计读取面。 */
async function startEnv({ gateway = {} } = {}) {
  const mock = await startHoldMock()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-h2-'))
  const gw = await startGateway(normalizeConfig({
    port: 0,
    adminToken: 'h2-test-admin',
    logDir,
    rpm: null, // 停用令牌桶：排除桶节奏噪声
    upstreams: { mock: { baseUrl: `http://127.0.0.1:${mock.port}`, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 1, admissionTimeoutMs: 60000, drainMs: 300, ...gateway },
  }))
  const base = `http://127.0.0.1:${gw.port}`
  let seq = 0
  const call = (opts = {}) => fetch(`${base}/mock/v1/chat/completions`, {
    method: 'POST',
    signal: opts.signal,
    headers: {
      'content-type': 'application/json',
      ...(opts.session !== undefined ? { 'x-deepseek-harness-session-id': opts.session } : {}),
      ...(opts.priority !== undefined ? { 'x-agentos-priority': opts.priority } : {}),
    },
    body: JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: `q${++seq}` }] }),
  })
  const stats = async () => await (await fetch(`${base}/scheduler/stats`)).json()
  const audit = async () => {
    const raw = await readFile(join(logDir, 'scheduler.ndjson'), 'utf8')
    return raw.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
  }
  const cleanup = async () => { await rm(logDir, { recursive: true, force: true }) }
  const stop = async () => { await gw.close(); await mock.close() }
  return { gw, base, mock, call, stats, audit, stop, cleanup }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- H2-a：ADMISSION_TIMEOUT 可见（race 交还裁决 + Retry-After + 审计） ----------

test('H2-a 准入超时交还裁决：深队列成员自适应 deadline 越 T1 → 503 ADMISSION_TIMEOUT + Retry-After，审计行在场', async () => {
  const env = await startEnv({ gateway: { admissionTimeoutMs: 4000, queueHardCapMs: 8000 } })
  const abortH = new AbortController()
  try {
    const h = env.call({ signal: abortH.signal }).catch(() => undefined) // 占住唯一 slot（hold 不放）
    await wait(150)
    // A：入队时队列空（ahead=0）→ 自适应 deadline = 到达+4s；队首+满载豁免一次
    // +1s → ~5s 被 QUEUE_TIMEOUT 收（同族对照件）。
    const a = env.call({ session: 'sess-a', priority: 'normal' })
    await wait(150)
    // B：入队时队列非空（ahead=1, sem=1, E=30s 冷启动）→ 自适应 deadline ≈ 到达
    // +4s+30s ≫ T1 8s → 调度核 watchdog 先出 ADMISSION_TIMEOUT（硬顶先杀序）。
    const b = env.call({ session: 'sess-b', priority: 'normal' })
    const t0 = Date.now()
    const rb = await b
    const elapsed = Date.now() - t0
    assert.equal(rb.status, 503, 'ADMISSION_TIMEOUT 503')
    assert.equal(rb.headers.get('x-agentos-error'), 'ADMISSION_TIMEOUT', '机器可读码头')
    assert.equal(rb.headers.get('retry-after'), '1', 'Retry-After 契约行在场（timeout 帧 retryAfterMs=1000）')
    const bb = await rb.json()
    assert.equal(bb?.error?.code, 'ADMISSION_TIMEOUT', '结构化 body')
    assert.ok(elapsed >= 7000 && elapsed < 11000, `T1（8s）附近被收（elapsed=${elapsed}ms）`)
    // 对照件 A：QUEUE_TIMEOUT（自适应 deadline 触顶，同族两码并存）。
    const ra = await a
    assert.equal(ra.status, 503)
    assert.equal(ra.headers.get('x-agentos-error'), 'QUEUE_TIMEOUT', '队首豁免窗内件 QUEUE_TIMEOUT（自适应 deadline 触顶）')
    // 收尾：放行 hold → h 拿到 200 落地（gw.close 不等无终态响应的连接）。
    await env.mock.release()
    const rh = await h
    assert.equal(rh.status, 200, 'hold 占槽件放行后正常落地（原子性）')
    await env.stop()
    const rows = (await env.audit()).filter((e) => e.event === 'REQUEST')
    assert.ok(rows.some((r) => r.outcome === 'ADMISSION_TIMEOUT' && typeof r.identity === 'string' && r.identity.length > 0),
      '审计 REQUEST outcome=ADMISSION_TIMEOUT 在场（identity 携带 = 回声记入同源）')
    assert.ok(rows.some((r) => r.outcome === 'QUEUE_TIMEOUT'), '审计 REQUEST outcome=QUEUE_TIMEOUT 在场')
  } finally { await env.stop(); await env.cleanup() }
})

// ---------- H2-b：T2 在途看门狗新键 watchdogMs 可达 ----------

test('H2-b T2 watchdogMs 新键可达：hang 上游 + watchdogMs=400 → 504 WATCHDOG（detail 含 (T2)）', async () => {
  const env = await startEnv({ gateway: { admissionTimeoutMs: 30000, watchdogMs: 400 } })
  try {
    const r = await env.call() // 直达 slot（空载），hold 400ms 后 watchdog 击杀
    assert.equal(r.status, 504, 'WATCHDOG 504')
    assert.equal(r.headers.get('x-agentos-error'), 'WATCHDOG')
    const b = await r.json()
    assert.equal(b?.error?.code, 'WATCHDOG')
    assert.match(String(b?.error?.detail ?? ''), /watchdogMs=400 \(T2\)/, 'detail 键面/档位（T2）')
  } finally { await env.stop(); await env.cleanup() }
})

// ---------- H2-c：双义键拆分兼容映射（normalizeConfig 机检/告警） ----------

test('H2-c 旧 deadlineMs 兼容映射两键 + 新键优先 + 机检 + 响亮告警', async () => {
  // 旧键同时映射两键（拆分前两键恒等值，行为不变）。
  const legacy = normalizeConfig({ gateway: { admissionTimeoutMs: 5000, deadlineMs: 25000 } })
  assert.equal(legacy.gateway.queueHardCapMs, 25000)
  assert.equal(legacy.gateway.watchdogMs, 25000)
  // 新键显式在场优先于旧键；两键可独立取值。
  const split = normalizeConfig({ gateway: { admissionTimeoutMs: 5000, deadlineMs: 25000, queueHardCapMs: 30000, watchdogMs: 45000 } })
  assert.equal(split.gateway.queueHardCapMs, 30000)
  assert.equal(split.gateway.watchdogMs, 45000)
  // 缺省均 600000（原缺省零变化）。
  const def = normalizeConfig({})
  assert.equal(def.gateway.queueHardCapMs, 600000)
  assert.equal(def.gateway.watchdogMs, 600000)
  // 机检：T1 准入硬顶 < 准入超时 拒启（键面更新）。
  assert.throws(() => normalizeConfig({ gateway: { admissionTimeoutMs: 30000, queueHardCapMs: 10000 } }), /queueHardCapMs/)
  // 旧键在场 → 响亮告警（stderr warnConfig 通道）。
  const orig = process.stderr.write.bind(process.stderr)
  let warned = ''
  process.stderr.write = (s) => { warned += String(s); return true }
  try { normalizeConfig({ gateway: { admissionTimeoutMs: 5000, deadlineMs: 25000 } }) } finally { process.stderr.write = orig }
  assert.match(warned, /gateway\.deadlineMs/)
  assert.match(warned, /queueHardCapMs/)
  assert.match(warned, /watchdogMs/)
})

// ---------- H2-d：指纹回声记入经集成路径真实生效 ----------

test('H2-d 指纹回声：QUEUE_TIMEOUT（调度核 timeout 路径）记 echo → 同身份 batch 重发提级 normal 越过 batch 先放行', async () => {
  // queueHardCapMs=6000：Y（被越过的对照件）最终由 T1 硬顶收（ADMISSION_TIMEOUT），
  // 连接自然落地，gw.close 不等无终态响应的活跃连接。
  const env = await startEnv({ gateway: { admissionTimeoutMs: 1200, queueHardCapMs: 6000 } })
  try {
    const h = env.call().catch(() => undefined) // 占住唯一 slot
    await wait(150)
    // X：batch 队列空入队 → deadline=到达+1.2s；队首+满载豁免一次 +1s → ~2.4s
    // QUEUE_TIMEOUT（调度核 timeout 路径 → 记 echo）。
    const x = env.call({ session: 'sess-x', priority: 'batch' })
    await wait(150)
    // Y：另一身份 batch，排在 X 后（不被提级，作对照）。
    const y = env.call({ session: 'sess-y', priority: 'batch' }).catch(() => undefined)
    const rx = await x
    assert.equal(rx.status, 503)
    assert.equal(rx.headers.get('x-agentos-error'), 'QUEUE_TIMEOUT')
    await rx.json()
    // Z：60s 回声窗内同身份（sess-x）batch 重发 → applyEcho 提级 normal →
    // 越过先入队的 Y（batch）先放行。
    const rzp = env.call({ session: 'sess-x', priority: 'batch' })
    await wait(300)
    await env.mock.release() // 放行 H → pump 按 normal(Z) > batch(Y) 放行（Z 在途，Y 仍排队）
    const rh = await h
    assert.equal(rh.status, 200)
    await wait(200) // 等 Z 被放行并转发到 mock（hold 中）
    // 核对面（先于 close 采，此时 Z 在途、Y 未放行）：Z 以 normal 档放行（回声提级
    // batch→normal 的直接证据），Y 仍以 batch 档排队（被 Z 越过）。
    const snap = await env.stats()
    const entries = snap.scheduler.identityDispatch.entries
    // 身份键是哈希（hdr:<sha16>/pfx:<sha16>），按档位区分：Z = 唯一 normal 档 hdr 键
    // （h 无会话头 = pfx 键；Y = batch 档 hdr 键；X 已被杀不出现在快照）。
    const zk = Object.keys(entries).find((k) => k.startsWith('normal|hdr|'))
    const yk = Object.keys(entries).find((k) => k.startsWith('batch|'))
    assert.ok(zk !== undefined, 'Z（sess-x）以 normal 档在册（回声提级 batch→normal 生效）')
    assert.ok(entries[zk]?.dispatched >= 1, `Z（${zk}）已放行`)
    assert.ok(yk !== undefined, 'Y（sess-y）仍为 batch 档')
    assert.ok(entries[yk]?.queued >= 1, `Y（${yk}）仍排队（被 Z 越过）`)
    await env.mock.release() // 第二次放行：收 Z 本体
    const rz = await rzp
    assert.equal(rz.status, 200, '回声提级件 Z 先放行成功')
    await env.mock.release() // 第三次放行：收 Y（此时已被放行转发到 mock）
    const ry = await y
    assert.equal(ry.status, 200, '对照件 Y 随后放行（不参与回声提级）')
  } finally { await env.stop(); await env.cleanup() }
})

// ---------- AG-7/AG-16 回归（全量审计 2026-11-07 调度内核批） ----------

test('H2-AG7 watchdog 504 竞速后：后台转发不再向上游发第二发（killed 终止 Gate1 重试）', async () => {
  // watchdog race 落败的 fwdP：首发在 killTimer destroy 时以 killed=true 收场。
  // 修复前 killed 不参与可重试判定 → Gate1 退避后第二发照打上游（hold mock
  // total=2，实测跑满时长、token 照计）；修复后 killed 终止 → 上游恒 1 发。
  const env = await startEnv({ gateway: { admissionTimeoutMs: 30000, watchdogMs: 300 } })
  try {
    const r = await env.call() // 空载直达 slot → hold → watchdog 504
    assert.equal(r.status, 504, 'WATCHDOG 504（竞速前置）')
    await env.mock.release().catch(() => {}) // 不管用：hold 队列已空也无害
    await wait(1200) // 覆盖 Gate1 首档退避（500ms±抖动）+ 第二发到达窗口
    assert.equal(env.mock.st.total, 1, `上游只收到 1 发（收到 ${env.mock.st.total} 发 = 修复后仍有泄漏）`)
  } finally { await env.stop(); await env.cleanup() }
})

test('H2-AG16 排水封顶：drain 预算耗尽仍有活跃连接 → 强制断连，停机时长不越过预算量级', async () => {
  // 在途请求挂在上游（watchdogMs 缺省 600s 不会击杀）→ drain 预算 300ms 内等不到
  // 归零。修复前 server.close() 继续等所有活跃连接（§13.2 排水预算不封顶，实测
  // 可拖满 watchdogMs 600s）；修复后 closeAllConnections 强制断连，close 即刻兑现。
  const env = await startEnv({ gateway: { admissionTimeoutMs: 30000, drainMs: 300 } })
  try {
    const abort = new AbortController()
    const h = env.call({ signal: abort.signal }).catch(() => undefined) // 在途挂住（hold）
    await wait(150)
    assert.equal(env.mock.st.total, 1, '前置：请求已到上游并 hold')
    const t0 = Date.now()
    await env.gw.close()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 5000, `close 在预算量级完成（elapsed=${elapsed}ms；修复前被活跃连接拖死）`)
    abort.abort()
    await env.stop()
    const rows = await env.audit()
    assert.ok(rows.some((e) => e.event === 'drain-force'), 'drain-force 审计行在场（§13.2 封顶语义成立）')
    assert.ok(rows.some((e) => e.event === 'drain-end' && e.forced === true), 'drain-end 行携带 forced 标记')
  } finally { await env.stop(); await env.cleanup() }
})
