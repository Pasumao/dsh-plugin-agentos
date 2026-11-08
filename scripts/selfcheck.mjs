/**
 * selfcheck.mjs — 离线纯函数自检（零依赖、零网络），驱动 ../dist/ 编译产物。
 *
 * 断言面：配置归一化与 ≤6 总尝试不变量机检（§5.12/§14）、身份四档+会话盐（§5.3）、
 * Gate1 决策（§5.13）、upstream 注册表启用规则（§14.2）、自健康采样。
 * `npm run selfcheck`，退出码 0/1。
 *
 * 若个别断言依赖的并行模块（scheduler/retry/routes/stats）尚未编译出来，
 * 该项记 skip（⏭）而不是失败；**加载失败（语法错误/依赖缺失等非未编译态）
 * 响亮失败**（P3：不再混为 skip 放行真损坏）；gateway 自身
 * （normalizeConfig）失败即失败。
 */
import assert from 'node:assert/strict'

let n = 0
let skipped = 0
const ok = (name) => { n++; console.log(`  ✅ ${name}`) }
const skip = (name, why) => { skipped++; console.log(`  ⏭ ${name} — skip（${why}）`) }
const section = (s) => console.log(`\n— ${s}`)

/**
 * 动态加载 dist 模块，区分两态（P3 审计：原版把「加载失败」混为「未编译」记
 * skip——发布链可放行真损坏）：
 *  - 未编译：ERR_MODULE_NOT_FOUND 且缺失物就是目标 dist 文件本身 → null
 *   （调用方 skip，提示先 build）；
 *  - 加载失败：其它一切（语法错误 / 目标模块自身依赖缺失 / 运行时异常）→
 *   **响亮失败**（throw，selfcheck 退出码非 0）——损坏的编译产物必须拦下，
 *   不能静默放行。
 */
async function imp(rel) {
  try {
    return await import(rel)
  } catch (e) {
    const code = e?.code
    const missing = String(e?.url ?? e?.message ?? '')
    const isMissingSelf = code === 'ERR_MODULE_NOT_FOUND'
      && (missing.includes('/dist/') || missing.includes('\\dist\\'))
      && missing.includes(rel.split('/').pop() ?? '')
    if (isMissingSelf) return null
    throw new Error(`selfcheck: ${rel} 加载失败（非「未编译」，禁止放行）：${e?.stack ?? String(e)}`)
  }
}

const gateway = await imp('../dist/gateway/core.js')
if (!gateway) {
  console.error('selfcheck: 无法加载 ../dist/gateway/core.js — 请先 `npm run build`')
  process.exit(1)
}
const { normalizeConfig } = gateway

// ---------- 1) 配置归一化默认值（§14） ----------
section('normalizeConfig 默认值（§14）')
{
  const cfg = normalizeConfig({})
  assert.equal(cfg.port, 8391)
  assert.equal(cfg.gateway.mode, 'enforce')
  assert.equal(cfg.gateway.concurrency, 4)
  assert.equal(cfg.gateway.admissionTimeoutMs, 120000)
  // 高-2 专项批：T1/T2 双义键拆分（§5.2/§5.12）——deadlineMs 拆为两键，缺省均 600000。
  assert.equal(cfg.gateway.queueHardCapMs, 600000, 'T1 准入硬顶缺省（高-2 拆键）')
  assert.equal(cfg.gateway.watchdogMs, 600000, 'T2 在途看门狗缺省（高-2 拆键）')
  // 旧双义键兼容映射：同时喂两键（拆分前两键恒等值，行为不变）。
  const legacy = normalizeConfig({ gateway: { admissionTimeoutMs: 5000, deadlineMs: 25000 } })
  assert.equal(legacy.gateway.queueHardCapMs, 25000, '旧 deadlineMs → queueHardCapMs 兼容映射')
  assert.equal(legacy.gateway.watchdogMs, 25000, '旧 deadlineMs → watchdogMs 兼容映射')
  // 新键显式在场时优先于旧键；两键可独立取值（拆键语义）。
  const split = normalizeConfig({ gateway: { admissionTimeoutMs: 5000, deadlineMs: 25000, queueHardCapMs: 30000, watchdogMs: 45000 } })
  assert.equal(split.gateway.queueHardCapMs, 30000, '新键优先于旧键（T1）')
  assert.equal(split.gateway.watchdogMs, 45000, '新键优先于旧键（T2）')
  assert.equal(cfg.gateway.drainMs, 30000)
  assert.equal(cfg.gateway.queueDeadlineMode, 'fixed', '§30-P2 恢复键：缺省 fixed = P1 现状行为')
  assert.equal(cfg.gateway.reserveSlotForHigh, false, '§18 恢复键：缺省 false 行为中性')
  // §19 三态协调（v0.9.0）新键（并入本项机检，保持 15 项结构）：
  assert.equal(cfg.gateway.queueFullRatio, 0.9, '§19 park 水位门：缺省 0.9')
  assert.equal(cfg.gateway.queueMax, 64, '§19 排队上限：缺省 64 = v0.9.0 前硬编码值（行为零变化）')
  assert.equal(
    normalizeConfig({ gateway: { queueFullRatio: 1.5, queueMax: 0 } }).gateway.queueFullRatio,
    0.9, '非法 queueFullRatio 归一层宽松回缺省（热切层才逐条拒绝）',
  )
  assert.equal(normalizeConfig({ gateway: { queueFullRatio: 1.5, queueMax: 0 } }).gateway.queueMax, 64, 'queueMax <1 回缺省')
  assert.equal(normalizeConfig({ gateway: { queueFullRatio: 0.5, queueMax: 1 } }).gateway.queueMax, 1, '合法收紧值原样保留')
  // v0.11.1 配置口接线批（低⑰⑱）：缺省零变化 + 非法响亮忽略回缺省。
  assert.equal(cfg.usageInjection, 'off', '§5.11 usageInjection：缺省 off（零变化）')
  assert.equal(normalizeConfig({ usageInjection: 'auto' }).usageInjection, 'auto', 'usageInjection auto 收')
  assert.equal(normalizeConfig({ usageInjection: 'on' }).usageInjection, 'off', '非法 usageInjection 响亮忽略回 off')
  assert.deepEqual(cfg.identity, { mode: 'auto' }, '§5.3 identity.mode：缺省 auto（零变化）')
  assert.equal(normalizeConfig({ identity: { mode: 'header' } }).identity.mode, 'header', 'identity.mode 单档收')
  assert.equal(normalizeConfig({ identity: { mode: 'hdr' } }).identity.mode, 'auto', '非法 identity.mode 响亮忽略回 auto')
  ok('port/网关七项默认值')

  assert.equal(cfg.retry.gate1MaxAttempts, 2)
  assert.equal(cfg.retry.maxTotalAttempts, 6, '总尝试 ≤6（§5.12）')
  assert.equal(cfg.retry.absorb429Max, 2)
  assert.ok(cfg.retry.gate1MaxAttempts <= cfg.retry.maxTotalAttempts)
  ok('retry 默认值 + ≤6 核算')
}

// ---------- 2) 不变量机检（§5.12） ----------
section('normalizeConfig 不变量机检')
{
  assert.throws(() => normalizeConfig({ retry: { maxTotalAttempts: 7 } }), /total-attempt invariant/)
  ok('maxTotalAttempts=7 拒绝（击穿 ≤6）')
  assert.throws(() => normalizeConfig({ retry: { gate1MaxAttempts: 9, maxTotalAttempts: 6 } }), /gate1 bound/)
  ok('gate1MaxAttempts > maxTotalAttempts 拒绝')
  assert.throws(() => normalizeConfig({ gateway: { admissionTimeoutMs: 30000, queueHardCapMs: 10000 } }), /queueHardCapMs/)
  ok('T1 准入硬顶 < 准入超时 拒绝（高-2 拆键后键面）')
}

// ---------- 3) 双态与脏输入防御（§14） ----------
section('shadow/enforce 双态 + 脏输入')
{
  const shadow = normalizeConfig({ gateway: { mode: 'shadow' } })
  assert.equal(shadow.gateway.mode, 'shadow')
  ok('shadow/enforce 双态可配')

  const dirty = normalizeConfig({ port: 'NaN', gateway: null, retry: 'x', extra: true })
  assert.equal(dirty.port, 8391)
  assert.equal(dirty.gateway.mode, 'enforce')
  // P2 起 §14 配置面扩展：pools/routing/rpm/rpmBurst/circuit/aimd 常驻归一（§14.1）；
  // 0.6.0 起 cacheTelemetry/dedup/capacityProbe 常驻归一（telemetry-notes §5.4/§29.4-13/14）；
  // 0.7.0 起 mem/console 常驻归一（§14.1 P4/P6——壳层建池/建 ConsoleHost 的选项源）；
  // 0.11.1 起 usageInjection/identity 常驻归一（低⑰⑱ 配置口接线批）；
  // 0.20.1 起 audit 常驻归一（DOC-2 审计轮转配置面）
  assert.deepEqual(Object.keys(dirty).sort(), ['aimd', 'audit', 'cacheTelemetry', 'capacityProbe', 'circuit', 'console', 'dedup', 'gateway', 'identity', 'mem', 'pools', 'port', 'retry', 'routing', 'rpm', 'rpmBurst', 'upstreams', 'usageInjection'], '未知字段不透传')
  assert.deepEqual(dirty.mem, { poolLimitMB: 4096, sessionWorkingSetMB: 512, scratchTTLh: 24 }, '§14.1 mem 默认')
  assert.deepEqual(dirty.console, { maxJobs: 6, resultRetentionH: 23, archiveBlockMaxMs: 600000 }, '§14.1 console 默认（F11=23h 严格 < scratch TTL 24h）')
  ok('非数值/异形输入落到默认值，形状不漂移')
  const up = normalizeConfig({ upstreams: { main: { baseUrl: 'https://api.example.com', apiKeyEnv: 'K', defaultPriority: 'batch', class: 'big', junk: 1 } } })
  assert.equal(up.upstreams.main.baseUrl, 'https://api.example.com')
  assert.equal(up.upstreams.main.defaultPriority, 'batch')
  assert.equal(up.upstreams.main.class, 'big')
  ok('upstream 表归一（优先级/分档保留，杂字段剔除）')
  const rw = normalizeConfig({ upstreams: { glm: { baseUrl: 'https://open.bigmodel.cn', apiKeyEnv: 'K', rewrite: { from: '/v1', to: '/api/paas/v4' } } } })
  assert.deepEqual(rw.upstreams.glm.rewrite, { from: '/v1', to: '/api/paas/v4' })
  const rwBad = normalizeConfig({ upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', rewrite: { from: 'v1', to: '/x' } } } })
  assert.equal(rwBad.upstreams.glm.rewrite, undefined)
  ok('upstream rewrite 归一（合法保留/非法丢弃，须以 / 开头）')
  const inline = normalizeConfig({ upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', apiKey: '1430abc.secret' } } })
  assert.equal(inline.upstreams.glm.apiKey, '1430abc.secret')
  const inlineEmpty = normalizeConfig({ upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', apiKey: '' } } })
  assert.equal(inlineEmpty.upstreams.glm.apiKey, undefined)
  ok('upstream apiKey 内联归一（非空保留/空串丢弃，优先于 env）')
}

// ---------- 4) 身份四档+会话盐 + §30-P2 调度核恢复件（§5.3/§5.2/§18/§29.4-16，依赖 scheduler.ts） ----------
section('identityOf 四档+会话盐')
{
  const sched = await imp('../dist/kernel/scheduler.js')
  if (!sched || typeof sched.identityOf !== 'function') {
    skip('显式/头档/前缀档 + 哈希摘要', 'dist/kernel/scheduler.js 未编译（子智能体 B 并行中）')
  } else {
    const a = sched.identityOf({ 'x-deepseek-harness-session-id': 'sess-1' }, {}, 'u1')
    const a2 = sched.identityOf({ 'x-deepseek-harness-session-id': 'sess-1' }, {}, 'u1')
    const b = sched.identityOf({}, { address: '127.0.0.1' }, 'u1')
    assert.equal(typeof a, 'string', '契约：identityOf 返回 string')
    assert.ok(a.length > 0)
    assert.equal(a, a2, '同输入同身份（确定性）')
    assert.equal(typeof b, 'string')
    assert.notEqual(a, b, '有会话头 vs 无会话头不塌缩为同类')

    // ---- §30-P2 恢复（v0.8.0）机检（并入本项，保持 15 项结构）：经 normalizeConfig
    // + 手动构造 scheduler，验证两键进核、三个热切 applier 注册后生效、非法值逐条拒绝。
    const scfg = gateway.normalizeConfig({ gateway: { queueDeadlineMode: 'adaptive', reserveSlotForHigh: true } })
    assert.equal(scfg.gateway.queueDeadlineMode, 'adaptive')
    assert.equal(scfg.gateway.reserveSlotForHigh, true)
    const s = new sched.LlmScheduler(['selfcheck-u'], scfg.gateway.concurrency, {
      mode: 'enforce',
      admissionTimeoutMs: scfg.gateway.admissionTimeoutMs,
      queueHardCapMs: scfg.gateway.queueHardCapMs,
      rpm: scfg.rpm,
      queueDeadlineMode: scfg.gateway.queueDeadlineMode,
      reserveSlotForHigh: scfg.gateway.reserveSlotForHigh,
    })
    try {
      assert.equal(s.adminConfigSnapshot().queueDeadlineMode, 'adaptive', '配置初值进核')
      assert.equal(s.adminConfigSnapshot().reserveSlotForHigh, true)
      assert.equal(s.adminConfigSnapshot().queueFullRatio, 0.9, '§19 水位门配置初值进核（构造 opts 缺省）')
      const appliers = new Map()
      s.registerAdminAppliers(appliers)
      assert.deepEqual(
        [...appliers.keys()].sort(),
        ['concurrency', 'queueDeadlineMode', 'queueFullRatio', 'reserveSlotForHigh', 'rpm'],
        '§29.4-16 键白名单（v0.9.0 起 +queueFullRatio；v0.18.0 起 +concurrency 共五件）',
      )
      appliers.get('queueDeadlineMode')('fixed')
      assert.equal(s.adminConfigSnapshot().queueDeadlineMode, 'fixed', '热切回 fixed 生效')
      appliers.get('queueDeadlineMode')('adaptive')
      appliers.get('reserveSlotForHigh')(false)
      assert.equal(s.adminConfigSnapshot().reserveSlotForHigh, false, '预留位热切生效')
      appliers.get('rpm')(600)
      assert.equal(s.statsSnapshot().upstreams['selfcheck-u'].bucket.rate, 0.01, 'rpm 热切直达桶（rate=rpm/60/1000，v0.20.1 BUG-1 tokensPerMs 量纲，与构造期同式）')
      appliers.get('queueFullRatio')(0.5)
      assert.equal(s.adminConfigSnapshot().queueFullRatio, 0.5, '§19 水位门热切生效')
      appliers.get('concurrency')(8)
      assert.equal(s.adminConfigSnapshot().concurrency, 8, 'v0.18.0 并发热切现值进快照')
      assert.throws(() => appliers.get('concurrency')(0))
      assert.throws(() => appliers.get('queueDeadlineMode')('bogus'), /fixed/)
      assert.throws(() => appliers.get('rpm')(-1))
      assert.throws(() => appliers.get('rpm')('600'))
      assert.throws(() => appliers.get('reserveSlotForHigh')('yes'))
      assert.throws(() => appliers.get('queueFullRatio')(0), /\(0,1\]/, '§19 水位门 0 拒绝')
      assert.throws(() => appliers.get('queueFullRatio')(1.5), /\(0,1\]/, '§19 水位门 >1 拒绝')
      assert.throws(() => appliers.get('queueFullRatio')('0.5'), /\(0,1\]/, '§19 水位门非数值拒绝')
      assert.equal(s.adminConfigSnapshot().queueFullRatio, 0.5, '非法值不误改现值')
      // §19 三态 429 计数快照形状（缺省全 0，常驻挂载）
      const snapStats = s.statsSnapshot().upstreams['selfcheck-u'].stats
      assert.deepEqual(snapStats, { admitted: 0, completed: 0, rejected: 0, absorbed429: 0, parked429: 0, passthrough429: 0 }, 'stats 三态 429 计数常驻')
      assert.equal(typeof s.circuitRemainingMs('selfcheck-u'), 'number', 'circuitRemainingMs 只读 accessor 在场（closed 态 0）')
      assert.equal(s.circuitRemainingMs('selfcheck-u'), 0)
      assert.equal(s.circuitRemainingMs('ghost'), 0, '未注册 upstream 返回 0')
      const disp = s.identityDispatchSnapshot()
      assert.deepEqual(Object.keys(disp).sort(), ['entries', 'total', 'truncated'], 'identityDispatch 形状')
      assert.equal(disp.total, 0)
      assert.equal(disp.truncated, 0)
      assert.notEqual(s.statsSnapshot().identityDispatch, undefined, 'statsSnapshot 顶层 identityDispatch 常驻')
    } finally {
      s.dispose()
    }
    ok('身份函数确定性 + 档位区分 + §30-P2 恢复件 + §19 三态协调件（键进核/四 applier 热切/拒非法）')
  }
}

// ---------- 5) Gate1 决策（§5.13，依赖 retry.ts） ----------
section('gate1Decide 决策')
{
  const retry = await imp('../dist/kernel/retry.js')
  if (!retry || typeof retry.gate1Decide !== 'function') {
    skip('Gate1 码集/上限决策', 'dist/kernel/retry.js 未编译（子智能体 A 并行中）')
  } else {
    const r500 = retry.gate1Decide(500, 1, 2)
    assert.equal(r500.action, 'retry', '500 可重试')
    const r400 = retry.gate1Decide(400, 1, 2)
    assert.equal(r400.action, 'terminal', '4xx 不重试')
    const r429 = retry.gate1Decide(429, 1, 2)
    assert.equal(r429.action, 'terminal', '429 不走重试通道（走吸收）')
    const over = retry.gate1Decide(500, 3, 2)
    assert.equal(over.action, 'terminal', '超上限不重试')
    assert.ok(typeof retry.gate1Decide(500, 1, 2).delayMs === 'number')
    ok('Gate1：码集/上限/429 分流')
  }
  if (!retry || typeof retry.gate2TerminalFrame !== 'function') {
    skip('Gate2 终态帧加工', 'dist/kernel/retry.js 未编译（子智能体 A 并行中）')
  } else {
    const f = retry.gate2TerminalFrame(503, { error: { message: 'x' } })
    assert.ok(f && 'status' in f && 'body' in f, '契约形状 {status, body}')
    ok('Gate2 终态帧契约形状')
  }
}

// ---------- 6) upstream 注册表（§14.2，依赖 routes.ts） ----------
section('UpstreamRegistry 启用规则')
{
  const routes = await imp('../dist/upstream/routes.js')
  if (!routes || typeof routes.UpstreamRegistry !== 'function') {
    skip('key 缺失/URL 非法 → 拒绝启用', 'dist/upstream/routes.js 未编译（子智能体 A 并行中）')
  } else {
    process.env.AGENTOS_TEST_KEY_OK = 'sk-x'
    const reg = new routes.UpstreamRegistry({
      good: { baseUrl: 'https://api.example.com', apiKeyEnv: 'AGENTOS_TEST_KEY_OK' },
      nokey: { baseUrl: 'https://api.example.com', apiKeyEnv: 'AGENTOS_TEST_KEY_MISSING' },
    })
    const good = reg.resolve('good')
    assert.equal(good.baseUrl, 'https://api.example.com')
    assert.equal(good.apiKeyEnv, 'AGENTOS_TEST_KEY_OK')
    assert.equal(reg.resolve('ghost'), undefined)
    assert.equal(typeof reg.parsePath('/good/v1/chat/completions').kind, 'string')
    ok('注册表 resolve/parsePath 契约形状')
  }
}

// ---------- 7) 自健康采样（§11，依赖 stats.ts） ----------
section('SelfHealth 采样')
{
  const stats = await imp('../dist/governance/stats.js')
  if (!stats || typeof stats.SelfHealth !== 'function') {
    skip('事件循环滞后 P50/95/99', 'dist/governance/stats.js 未编译（子智能体 A 并行中）')
  } else {
    const h = new stats.SelfHealth()
    for (let i = 0; i < 5; i++) h.tick()
    const s = h.snapshot()
    const finite = (x) => typeof x === 'number' && Number.isFinite(x)
    assert.ok(finite(s.p50) && finite(s.p95) && finite(s.p99), `p50=${s.p50} p95=${s.p95} p99=${s.p99}（冷启动允许负哨兵值）`)
    ok('SelfHealth P50/95/99 数值合法')
  }
}

console.log(`\nselfcheck: ${n} 项通过, ${skipped} 项 skip ${n > 0 ? '✅' : '❌'}`)
process.exit(n > 0 ? 0 : 1)
