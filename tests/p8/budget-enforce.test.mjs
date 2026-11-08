/**
 * budget-enforce.test.mjs — §29.4-2 预算准入闸门 enforce 态（壳层侧，v0.9.0 批）
 *
 * 测试 ↔ 交付规格对照（DESIGN.md §29.4-2「网关准入前 check：allowed=false 停准入，
 * 预算用尽即断流，宁停不超」+ 契约桩 types.ts AdmissionGate 三型 / gateway/core.ts
 * 准入前单次裁决 fail-open / errors.ts BUDGET_BLOCKED）：
 *   ①  缺省 off：apply 从不注入闸门（setAdmissionGate 零调用 = 行为零变化）
 *       ①b budgetEnforce:true：注入恰一次（primary 形状），dispose 先拆再停
 *       ①c admissionGateIo `?.` 防：client 形状（无 setAdmissionGate）不抛
 *       ①d 开关解析从宽：true/'true' → on，其余（缺失/false/'false'/'1'/1）一律 off
 *   ②  on + 超限身份：allowed:false + reason 对 + retryAfterMs = 到本地午夜
 *       （向上取整、≥1000 地板、整数）；每次拦截一行 BUDGET_BLOCK 审计
 *       ②b task-limit：reason 对 + pause 全局闩锁（零用量他身份同拦）
 *   ③  on + 未超限：undefined 放行（含无限额缺省账本恒放行）
 *   ④  budget.check 抛错 → undefined（§12.4 fail-open，与网关侧兜底双保险）
 *   ⑤  日切复位（唯一恢复路径）：跨午夜后 gate 恢复 undefined；23:59 拦截
 *       retryAfterMs 恰 60000；⑤b 午夜前 500ms → ≥1000 地板恰 1000
 *   ⑥  网关 seam 集成（startGateway port:0 + 恒拒 gate 注入）：503 +
 *       X-AgentOS-Error: BUDGET_BLOCKED + retry-after 头 + body.error.code，
 *       upstream 零打击（零网络）；不带 retryAfterMs → 无该头；抛错 gate →
 *       照常走完（fail-open）；setAdmissionGate(undefined) 拆除后照常；
 *       网关审计行 REQUEST outcome=BUDGET_BLOCKED 落 scheduler.ndjson
 *
 * 骨架先例：budget.test.mjs（BudgetManager 注入时钟）/ scripts/shell-check.mjs
 * （apply 假宿主 + admissionGateIo 换间谍核调用次数）/ tests/wsgw（临时端口 +
 * 进程内假上游）。全程零真实上游（拦截路在准入前拒绝，放行路打本进程假上游）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetManager, localDayKey } from '../../dist/governance/budget.js'
import { normalizeConfig, startGateway } from '../../dist/gateway/core.js'
import { admissionGateIo, apply, createBudgetAdmissionGate, parseBudgetEnforce } from '../../dist/index.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** canonical usage 便捷构造（同 budget.test.mjs）。 */
function usage(input = null, output = null) {
  return { input, output, cacheRead: null, cacheWrite: null, total: null }
}

/** 测试侧独立复算：到下一次本地午夜日切的毫秒（与 budget.ts day 语义同口径）。 */
function msUntilMidnight(nowMs) {
  const d = new Date(nowMs)
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0)
  return next.getTime() - nowMs
}

// §14.2 key 纪律：env 缺失时 upstream 拒绝启用（§14.2 在闸门 seam 之前 503）——测试自备 key。
process.env.DS_KEY ??= 'test-key'

/** AdmissionGateContext 便捷构造（identity = 身份键，与影子闸门同口径直用）。 */
const gateCtx = (identity = 'sess:abc', upstream = 'up1') => ({ upstream, identity, priority: 'normal' })

/** 捕获桩审计（BudgetGateDeps.audit 同形）。 */
const captureAudit = () => {
  const rows = []
  return { rows, write: (e) => rows.push(e) }
}

/** 最小假宿主（shell-check 同款收窄：apply 对缺服务全防御，无需 Proxy 保真）。 */
function fakeHost() {
  const cleanups = []
  return {
    cleanups,
    ctx: {
      effect(cb) {
        const r = cb()
        if (typeof r === 'function') cleanups.push(r)
      },
      get: () => undefined,
      on: () => () => {},
    },
  }
}

// ================= ① 缺省 off = 行为零变化 =================

test('① 缺省 off：apply 从不注入闸门（admissionGateIo.install 零调用）', async () => {
  const host = fakeHost()
  let installCalls = 0
  const orig = admissionGateIo.install
  admissionGateIo.install = () => { installCalls++ }
  try {
    // 无 budgetEnforce 键 = 缺省 off（显式 false 同理）
    apply(host.ctx, { port: 0, upstreams: {}, budgetEnforce: false })
    await delay(400) // 等网关启动 + 全部 started.then 有机会跑
    assert.equal(installCalls, 0, 'off 态 setAdmissionGate 从未被调（闸门 seam 缺省直通）')
  } finally {
    admissionGateIo.install = orig
    for (const off of host.cleanups) { await off().catch(() => {}) }
  }
})

test('①b budgetEnforce:true：apply 注入闸门恰一次（primary 形状）；dispose 先拆再停', async () => {
  const host = fakeHost()
  const installed = []
  const uninstalled = []
  const oi = admissionGateIo.install
  const ou = admissionGateIo.uninstall
  admissionGateIo.install = (g, gate) => { installed.push({ g, gate }) }
  admissionGateIo.uninstall = (g) => { uninstalled.push(g) }
  let cleaned = false
  try {
    apply(host.ctx, { port: 0, upstreams: {}, budgetEnforce: true })
    for (let i = 0; i < 100 && installed.length === 0; i++) await delay(20)
    assert.equal(installed.length, 1, 'on 态注入恰一次（网关就绪后）')
    const { g, gate } = installed[0]
    assert.equal(typeof gate, 'function', '注入的是闸门函数')
    assert.equal(typeof g.setAdmissionGate, 'function', 'primary 态 StartedGateway 才有 seam')
    assert.equal(uninstalled.length, 0, 'dispose 前不拆')
    await host.cleanups[0]()
    cleaned = true
    assert.equal(uninstalled.length, 1, 'dispose 拆除恰一次')
    assert.equal(uninstalled[0], g, '拆的是同一网关实例')
  } finally {
    admissionGateIo.install = oi
    admissionGateIo.uninstall = ou
    if (!cleaned && host.cleanups.length > 0) { await host.cleanups[0]().catch(() => {}) }
  }
})

test('①c admissionGateIo `?.` 防：client 形状（无 setAdmissionGate）安装/拆除都不抛', () => {
  const clientLike = { port: 1, mode: 'client', close: async () => {} }
  assert.doesNotThrow(() => admissionGateIo.install(clientLike, () => undefined))
  assert.doesNotThrow(() => admissionGateIo.uninstall(clientLike))
})

test('①d 开关解析从宽：true/\'true\' → on，其余（缺失/false/\'false\'/\'1\'/1）一律 off', () => {
  assert.equal(parseBudgetEnforce(undefined), false)
  assert.equal(parseBudgetEnforce(null), false)
  assert.equal(parseBudgetEnforce('str'), false)
  assert.equal(parseBudgetEnforce(42), false)
  assert.equal(parseBudgetEnforce({}), false)
  assert.equal(parseBudgetEnforce({ budgetEnforce: undefined }), false)
  assert.equal(parseBudgetEnforce({ budgetEnforce: false }), false)
  assert.equal(parseBudgetEnforce({ budgetEnforce: 'false' }), false)
  assert.equal(parseBudgetEnforce({ budgetEnforce: '1' }), false)
  assert.equal(parseBudgetEnforce({ budgetEnforce: 1 }), false)
  assert.equal(parseBudgetEnforce({ budgetEnforce: true }), true)
  assert.equal(parseBudgetEnforce({ budgetEnforce: 'true' }), true)
})

test('①e P2-B 响亮忽略：键存在但值非法（\'on\'/1/\'1\'/[]/{}/NaN）→ 恰一行 stderr 告警且仍按 off；合法值/缺省零告警', () => {
  const orig = process.stderr.write.bind(process.stderr)
  const lines = []
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try {
    // 非法值：行为不变（off）+ 每值恰一行告警（含键名，可定位配置手滑）
    for (const v of ['on', 1, '1', [], {}, Number.NaN]) {
      const before = lines.length
      assert.equal(parseBudgetEnforce({ budgetEnforce: v }), false, `非法值 ${String(v)} 仍按 off（宁可不拦、不可误拦）`)
      assert.equal(lines.length, before + 1, `非法值 ${String(v)} 恰一条告警（修复前静默）`)
      assert.ok(lines[before].includes('budgetEnforce'), '告警含键名')
      assert.ok(lines[before].includes('ignored'), '告警标明响亮忽略')
    }
    // 合法值（true/'true'/false/'false'/显式 null）与键缺失：零告警
    const before = lines.length
    assert.equal(parseBudgetEnforce({ budgetEnforce: true }), true)
    assert.equal(parseBudgetEnforce({ budgetEnforce: 'true' }), true)
    assert.equal(parseBudgetEnforce({ budgetEnforce: false }), false)
    assert.equal(parseBudgetEnforce({ budgetEnforce: 'false' }), false)
    assert.equal(parseBudgetEnforce({ budgetEnforce: null }), false, '显式 null = 合法显式关（同 parseBudgetLimits 口径）')
    assert.equal(parseBudgetEnforce({ budgetEnforce: undefined }), false, '键缺失 = 缺省，静默')
    assert.equal(parseBudgetEnforce(undefined), false, 'config 非对象 = 缺省，静默')
    assert.equal(lines.length, before, '合法值/缺省零告警（不刷屏）')
  } finally {
    process.stderr.write = orig
  }
})

// ================= ②③④⑤ 闸门本体（工厂直驱，注入时钟） =================

test('② 超限（day-limit）：allowed:false + retryAfterMs=到本地午夜（整数、≥1000）；每次拦截一行 BUDGET_BLOCK', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 100 })
  m.record('sess:abc', usage(60, 60)) // 120 ≥ 100
  const audit = captureAudit()
  const gate = createBudgetAdmissionGate({ budget: m, audit, now: () => 1 })
  const v = gate(gateCtx('sess:abc'))
  assert.equal(v.allowed, false)
  assert.equal(v.reason, 'day-limit')
  assert.ok(Number.isInteger(v.retryAfterMs), 'retryAfterMs 是整数毫秒')
  assert.equal(v.retryAfterMs, Math.max(1000, Math.ceil(msUntilMidnight(1))), '到日切毫秒，ceil + ≥1000 地板')
  // BUDGET_BLOCK 审计行：照 BUDGET_WARN 形状（event/reason/day/taskId/task）
  assert.equal(audit.rows.length, 1)
  assert.equal(audit.rows[0].event, 'BUDGET_BLOCK')
  assert.equal(audit.rows[0].reason, 'day-limit')
  assert.equal(audit.rows[0].taskId, 'sess:abc')
  assert.equal(audit.rows[0].day.day, localDayKey(1))
  assert.equal(audit.rows[0].task.usedTokens, 120)
  // 每次拦截都记审计（非上升沿——上升沿告警语义归影子通道的 BUDGET_WARN）
  gate(gateCtx('sess:abc'))
  assert.equal(audit.rows.length, 2)
})

test('②b 超限（task-limit）：reason 对；pause 全局闩锁后零用量他身份同拦', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 100000, taskLimitTokens: 50 })
  m.record('sess:a', usage(30, 30)) // 60 ≥ 50
  const gate = createBudgetAdmissionGate({ budget: m, audit: captureAudit() })
  const vA = gate(gateCtx('sess:a'))
  assert.equal(vA.allowed, false)
  assert.equal(vA.reason, 'task-limit')
  // 电源管理 = 拉闸不是熔丝：B 身份即便零用量也停（BudgetManager 既有语义）
  const vB = gate(gateCtx('sess:b'))
  assert.equal(vB.allowed, false)
  assert.equal(vB.reason, 'task-limit')
})

test('③ 未超限 → undefined 放行（含无限额缺省账本恒放行）', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 1000, taskLimitTokens: 100 })
  m.record('sess:a', usage(30, 30)) // 60，未触任何限
  const audit = captureAudit()
  const gate = createBudgetAdmissionGate({ budget: m, audit })
  assert.equal(gate(gateCtx('sess:a')), undefined)
  assert.equal(audit.rows.length, 0, '放行不写拦截审计')
  // 无限额账本（壳层现状形态）：恒放行
  const gate2 = createBudgetAdmissionGate({ budget: new BudgetManager({ now: () => 1 }), audit: captureAudit() })
  assert.equal(gate2(gateCtx('sess:any')), undefined)
})

test('④ budget.check 抛错 → undefined（§12.4 fail-open，与网关侧兜底双保险）', () => {
  const boom = { check: () => { throw new Error('ledger boom') } }
  const gate = createBudgetAdmissionGate({ budget: boom, audit: captureAudit() })
  assert.equal(gate(gateCtx('sess:a')), undefined)
  // 审计通道炸同样不反噬（内层 try 吸收）
  const gate2 = createBudgetAdmissionGate({ budget: boom, audit: { write: () => { throw new Error('audit boom') } } })
  assert.equal(gate2(gateCtx('sess:a')), undefined)
})

test('⑤ 日切复位（唯一恢复路径）：23:59 拦截 retryAfterMs 恰 60000；跨午夜后恢复 undefined', () => {
  const before = new Date()
  before.setHours(23, 59, 0, 0)
  const tBefore = before.getTime()
  const tAfter = tBefore + 2 * 60 * 1000 // 跨午夜（任意时区成立）
  let t = tBefore
  const m = new BudgetManager({ now: () => t, dayLimitTokens: 10 })
  m.record('sess:x', usage(50, 50))
  const gate = createBudgetAdmissionGate({ budget: m, audit: captureAudit(), now: () => t })
  const v = gate(gateCtx('sess:x'))
  assert.equal(v.allowed, false)
  assert.equal(v.retryAfterMs, 60000, '23:59:00 距本地午夜恰 60s（ceil 原值）')
  t = tAfter // 惰性日切在 check 内生效：清零 + pause 复位
  assert.equal(gate(gateCtx('sess:x')), undefined, '日切复位后放行恢复')
  // 复位后再超限 → 再拦（恢复-再断流循环成立）
  m.record('sess:x', usage(50, 50))
  assert.equal(gate(gateCtx('sess:x')).allowed, false)
})

test('⑤b ≥1000 地板：午夜前 500ms 拦截 → retryAfterMs 恰 1000', () => {
  const late = new Date()
  late.setHours(23, 59, 59, 500)
  const t = late.getTime()
  const m = new BudgetManager({ now: () => t, dayLimitTokens: 10 })
  m.record('sess:x', usage(50, 50))
  const gate = createBudgetAdmissionGate({ budget: m, audit: captureAudit(), now: () => t })
  assert.equal(gate(gateCtx('sess:x')).retryAfterMs, 1000, '尾差 <1s 按 1s 答（防 0 秒忙转）')
})

// ================= ⑥ 网关 seam 集成（临时端口 + 恒拒/抛错 gate） =================

/** 进程内假上游（wsgw 骨架收窄）：记录收到的请求数，恒回 200。 */
async function startFakeUpstream() {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ path: req.url, marker: body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 1 } }))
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

test('⑥ 网关 seam 集成：恒拒 → 503+BUDGET_BLOCKED+retry-after（上游零打击）；抛错 fail-open；拆除后照常', async () => {
  const up = await startFakeUpstream()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-budget-enforce-'))
  const gw = await startGateway(normalizeConfig({
    port: 0, // 随机端口（严禁 8391/9001）
    logDir,
    rpm: null, // 停令牌桶：排除桶节奏噪声
    dedup: { enabled: false }, // 关在途合并：拦截/放行两路互不干扰
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKeyEnv: 'DS_KEY' } },
    gateway: { mode: 'enforce', concurrency: 1, admissionTimeoutMs: 5000, deadlineMs: 15000, drainMs: 2000 },
    retry: { gate1MaxAttempts: 1, maxTotalAttempts: 2, absorb429Max: 2 },
  }))
  const base = `http://127.0.0.1:${gw.port}`
  const call = () => fetch(`${base}/up1/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'm1' }] }),
  })
  let closed = false
  const stop = async () => {
    if (closed) return
    closed = true
    await gw.close().catch(() => {})
    await up.close()
  }
  try {
    assert.notEqual(gw.port, 8391)
    assert.notEqual(gw.port, 9001)
    // 恒拒 + retryAfterMs=3000 → 503 契约帧（宁停不超），上游零打击
    gw.setAdmissionGate(() => ({ allowed: false, reason: 'test-block', retryAfterMs: 3000 }))
    const r1 = await call()
    assert.equal(r1.status, 503)
    assert.equal(r1.headers.get('x-agentos-error'), 'BUDGET_BLOCKED')
    assert.equal(r1.headers.get('retry-after'), '3', 'retryAfterMs 换算秒进头（ceil）')
    const b1 = await r1.json()
    assert.equal(b1.error.code, 'BUDGET_BLOCKED')
    assert.equal(b1.error.retryAfterMs, 3000)
    assert.ok(String(b1.error.detail).includes('test-block'), 'verdict.reason 进 detail')
    assert.equal(up.seen.length, 0, '闸门在准入前拒绝：上游零打击（零网络）')

    // 恒拒但不带 retryAfterMs → 仍拦，但无 retry-after 头（契约：缺省不带）
    gw.setAdmissionGate(() => ({ allowed: false }))
    const r2 = await call()
    assert.equal(r2.status, 503)
    assert.equal(r2.headers.get('x-agentos-error'), 'BUDGET_BLOCKED')
    assert.equal(r2.headers.get('retry-after'), null)
    await r2.text()

    // 抛错 gate → 网关侧 fail-open，请求照常走完（§12.4 双保险之外侧）
    gw.setAdmissionGate(() => { throw new Error('boom') })
    const r3 = await call()
    assert.equal(r3.status, 200)
    assert.equal(up.seen.length, 1)

    // setAdmissionGate(undefined) 拆除 → 恢复直通
    gw.setAdmissionGate(undefined)
    const r4 = await call()
    assert.equal(r4.status, 200)
    assert.equal(up.seen.length, 2)

    await stop()
    const rows = (await readFile(join(logDir, 'scheduler.ndjson'), 'utf8'))
      .split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
    const blocked = rows.filter((e) => e.event === 'REQUEST' && e.outcome === 'BUDGET_BLOCKED')
    assert.equal(blocked.length, 2, '每次拦截一行网关审计')
    assert.equal(blocked[0].upstream, 'up1')
    assert.equal(rows.filter((e) => e.event === 'REQUEST' && e.outcome === 'ok').length, 2, '放行路审计对照')
  } finally {
    await stop()
    await rm(logDir, { recursive: true, force: true })
  }
})
