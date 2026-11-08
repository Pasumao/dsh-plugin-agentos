/**
 * budget-limits-config.test.mjs — 预算限额进配置 + admin 热切（§29.4-2/§29.4-16，v0.10.0 批）
 *
 * 测试 ↔ 交付规格对照（契约桩 src/shell/budget-gates.ts parseBudgetLimits / budgetAdminIo /
 * createShadowBudgetCheck（src/index.ts 再导出）+ src/governance/budget.ts setLimits/persistPath；接线 = apply）：
 *   ①  parseBudgetLimits 表驱动：缺 budget/非对象(null/数组/标量)→invalid 空；
 *       正数 floor；显式 null→不限且不算 invalid；0/-1/NaN/Infinity/'2000000'/对象
 *       →invalid；weights 合法合并/非法与未知键→`weights.<key>`/非对象→'weights'
 *   ②  apply 接线：config 带 budget.* → status 视图 limits 生效 + persist.enabled
 *       （logDir）；不带 → limits 恒 null（**零变化主断言**）；invalid → stderr
 *       告警且不限额；weights 接线 → 加权记账口径生效（usedTokens 按权重）
 *   ③  影子端到端：限额 + enforce off → 过线请求自身照常完成 + BUDGET_WARN 恰一行
 *       + bus near-limit/pause 各一 + 后续请求照常（无闸门）+ state=pause
 *   ④  enforce 端到端：限额 + budgetEnforce:true → 过线请求自身完成（原子性），
 *       下一请求 503 BUDGET_BLOCKED + Retry-After≈到本地午夜 + BUDGET_BLOCK 每拦
 *       一行；day-limit 与 task-limit reason 各一；task-limit 全局闩锁（零用量
 *       他身份同拦）
 *   ⑤  热切：POST /scheduler/admin/config → applied + snapshot limits 变；非法值
 *       → 207 rejected + 原值不变；无 token 401；pause 中升额不复活；client 形状
 *       `?.` 不抛（budgetAdminIo 间谍件，admissionGateIo 先例）+ applier 值语义
 *   ⑥  日切恢复 + WARN 闩锁清除（createShadowBudgetCheck + 注入时钟）：过线告警
 *       恰一次 → 跨午夜恢复 allowed 清闩 → 再超限再告（上升沿重武装）
 *   ⑦  setLimits 直测：undefined 键 no-op / null 清限额 / 非法值→不限 / weights
 *       不受影响 / snapshot 立即反映 / 降额不回溯闩锁（下一次 check 才 trip）/
 *       升额不解除 pause
 *   ⑧  persistPath 行为：logDir 配置 → 请求记账落 budget-day.json（关闭「重启
 *       清账绕限额」旁路）；无 logDir → 纯内存（persist.enabled=false）
 *
 * 骨架先例：budget-enforce.test.mjs（假宿主/注入时钟/捕获桩/admissionGateIo 间谍）
 * 全程零真实上游（放行路打本进程假上游；admin 热切路纯网关回环）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetManager, localDayKey } from '../../dist/governance/budget.js'
import { apply, budgetAdminIo, createShadowBudgetCheck, parseBudgetLimits } from '../../dist/index.js'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

/** canonical usage 便捷构造（同 budget.test.mjs）。 */
function usage(input = null, output = null) {
  return { input, output, cacheRead: null, cacheWrite: null, total: null }
}

/** 测试侧独立复算：到下一次本地午夜日切的毫秒（与 budget.ts 同口径）。 */
function msUntilMidnight(nowMs) {
  const d = new Date(nowMs)
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0)
  return next.getTime() - nowMs
}

/** 身份键复算（scheduler.identityOf ext: 路径，sha256 前 16 hex）。 */
const extIdentity = (raw) => 'ext:' + createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16)

/** 轮询直至断言真值或超时（E2E 遥测桥是异步到达）。 */
async function until(fn, timeoutMs = 5000, step = 25) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) throw new Error('until: timeout')
    await delay(step)
  }
}

/**
 * Windows 句柄延迟清理（v0.20.1）：gateway 关停后 budget-day.json / 审计 ndjson
 * 的写句柄释放有延迟，rm 立即跑会 ENOTEMPTY/EPERM（2026-11-01 全量复跑在案）。
 * 带重试的目录清理——重试耗尽不判用例失败（临时目录留给 OS 清扫）。
 */
async function rmRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      return
    } catch {
      if (i === attempts - 1) return
      await delay(150)
    }
  }
}

/** 捕获桩审计（ShadowBudgetCheckDeps.audit 同形）。 */
const captureAudit = () => {
  const rows = []
  return { rows, write: (e) => rows.push(e) }
}

/** 假宿主：webServer 可选挂载（路由表捕获——/agentos/status 视图断言入口）。 */
function fakeHost({ withWebServer = false } = {}) {
  const cleanups = []
  const routes = new Map()
  return {
    cleanups,
    routes,
    ctx: {
      effect(cb) {
        const r = cb()
        if (typeof r === 'function') cleanups.push(r)
      },
      get: (name) => {
        if (name === 'webServer' && withWebServer) {
          return {
            register(route) {
              routes.set(route.path, route.handler)
              return () => routes.delete(route.path)
            },
          }
        }
        return undefined
      },
      on: () => () => {},
    },
  }
}

/** 假 res 桩（status handler 只用 writeHead/end/headersSent）。 */
function stubRes() {
  return {
    headersSent: false,
    status: null,
    bodyText: '',
    writeHead(status) { this.status = status; this.headersSent = true; return this },
    end(body) { if (body !== undefined && body !== null) this.bodyText += body.toString() },
  }
}

/** 调 /agentos/status 拿视图（handler 内部自等 started，apply 后立即可调）。 */
async function statusOf(host) {
  const handler = host.routes.get('/agentos/status')
  const res = stubRes()
  await handler({ method: 'GET' }, res) // P3-10 method 闸：桩请求须带真实 method（非 GET/HEAD → 405）
  return { status: res.status, body: JSON.parse(res.bodyText) }
}

/** 模块级间谍（admissionGateIo 先例：ESM 绑定只读 → 换对象成员；apply 恒注册 →
 * 任何测试都能借它拿到本次 apply 的 StartedGateway.port——bootApply 先清捕获防
 * 拿到上一测试已关停的网关）。 */
let capturedGw = null
const _origRegister = budgetAdminIo.register
budgetAdminIo.register = (g, budget) => { capturedGw = g; return _origRegister(g, budget) }
async function gatewayPortOf() {
  return until(() => (capturedGw !== null ? capturedGw.port : null))
}

/** apply 启动器（先清模块级间谍捕获，防陈旧端口）。 */
function bootApply(host, config) {
  capturedGw = null
  apply(host.ctx, config)
  return async () => {
    for (const off of host.cleanups) { await off().catch(() => {}) }
  }
}

/** 进程内假上游（budget-enforce ⑥ 同款）：恒回 openai-plain usage 120 tokens。 */
async function startFakeUpstream() {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ path: req.url, marker: body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 60, completion_tokens: 60 }, // 加权 120（缺省权重）
      }))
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

/** E2E 便捷：过网关发一条 chat 请求（identity 头可控）。 */
const chatCall = (base, identity) => fetch(`${base}/up1/v1/chat/completions`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(identity !== undefined ? { 'x-agentos-identity': identity } : {}),
  },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'm1' }] }),
})

/**
 * 壳层审计文件实际路径。注意（v0.9.0 既有口径，非本批引入）：index.ts 把
 * `join(logDir, 'agentos-shell.ndjson')` 作为 **logDir** 传给 AuditLog（其构造器
 * 固定追加 'scheduler.ndjson' 文件名，stats.ts 冻结改不得）——实际落盘 =
 * `<logDir>/agentos-shell.ndjson/scheduler.ndjson`（目录名 agentos-shell.ndjson）。
 * 与网关自己的 scheduler.ndjson 分属不同目录，无双写交叉；本测试按实际路径读。
 */
function shellAuditFile(logDir) {
  return join(logDir, 'agentos-shell.ndjson', 'scheduler.ndjson')
}

/** 读 ndjson 审计文件为对象数组。 */
async function readNdjson(file) {
  const text = await readFile(file, 'utf8')
  return text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
}

// ================= ① parseBudgetLimits 表驱动 =================

test('① 缺 budget / 非对象（null/数组/标量）→ 全不限额且 invalid 空（缺省静默零告警）', () => {
  for (const raw of [undefined, null, [1, 2], 'obj', 42, true]) {
    const r = parseBudgetLimits(raw)
    assert.deepEqual(r, { invalid: [] }, `raw=${JSON.stringify(raw)}`)
  }
})

test('① 正数 floor：dayLimitTokens/taskLimitTokens 取整（token 为整数）', () => {
  const r = parseBudgetLimits({ dayLimitTokens: 2000000.9, taskLimitTokens: 50.2 })
  assert.equal(r.dayLimitTokens, 2000000)
  assert.equal(r.taskLimitTokens, 50)
  assert.deepEqual(r.invalid, [])
})

test('① 显式 null → 不限额（合法的显式关，不算 invalid）', () => {
  const r = parseBudgetLimits({ dayLimitTokens: null, taskLimitTokens: null })
  assert.equal(r.dayLimitTokens, undefined)
  assert.equal(r.taskLimitTokens, undefined)
  assert.deepEqual(r.invalid, [])
})

test('① 非法值逐键：0/-1/NaN/Infinity/\'2000000\'/对象 → 键名进 invalid（响亮忽略=不限）', () => {
  const r = parseBudgetLimits({ dayLimitTokens: 0, taskLimitTokens: -1 })
  assert.deepEqual(r.invalid.sort(), ['dayLimitTokens', 'taskLimitTokens'])
  assert.deepEqual(parseBudgetLimits({ dayLimitTokens: NaN }).invalid, ['dayLimitTokens'])
  assert.deepEqual(parseBudgetLimits({ dayLimitTokens: Infinity }).invalid, ['dayLimitTokens'])
  assert.deepEqual(parseBudgetLimits({ taskLimitTokens: '2000000' }).invalid, ['taskLimitTokens'], '字符串不做数字化（配置手滑不该开出闸）')
  assert.deepEqual(parseBudgetLimits({ dayLimitTokens: { value: 5 } }).invalid, ['dayLimitTokens'])
})

test('① weights 合法合并：四键全收（含 0 值——0 是合法权重）', () => {
  const r = parseBudgetLimits({ weights: { input: 2, output: 3, cacheRead: 0, cacheWrite: 1.5 } })
  assert.deepEqual(r.weights, { input: 2, output: 3, cacheRead: 0, cacheWrite: 1.5 })
  assert.deepEqual(r.invalid, [])
})

test('① weights 部分非法：合法键照收、非法键 `weights.<key>` 进 invalid', () => {
  const r = parseBudgetLimits({ weights: { input: 2, output: -1, cacheRead: Infinity } })
  assert.deepEqual(r.weights, { input: 2 }, '合法键仍合并')
  assert.deepEqual(r.invalid.sort(), ['weights.cacheRead', 'weights.output'])
})

test('① weights 未知键 → `weights.<key>` 进 invalid（防拼写错静默走默认）', () => {
  const r = parseBudgetLimits({ weights: { inputs: 2 } })
  assert.equal(r.weights, undefined, '全非法 → 整组不收')
  assert.deepEqual(r.invalid, ['weights.inputs'])
})

test('① weights 非对象（数组/标量）→ \'weights\' 进 invalid；缺失/显式 null → 用默认权重不算 invalid', () => {
  assert.deepEqual(parseBudgetLimits({ weights: [] }).invalid, ['weights'])
  assert.deepEqual(parseBudgetLimits({ weights: 'big' }).invalid, ['weights'])
  assert.deepEqual(parseBudgetLimits({ weights: 42 }).invalid, ['weights'])
  assert.deepEqual(parseBudgetLimits({ weights: undefined }).invalid, [])
  assert.deepEqual(parseBudgetLimits({ weights: null }).invalid, [])
})

test('① 组合：合法 limits + 非法 weights → 两面各自成立', () => {
  const r = parseBudgetLimits({ dayLimitTokens: 100, weights: { nope: 1 } })
  assert.equal(r.dayLimitTokens, 100)
  assert.deepEqual(r.invalid, ['weights.nope'])
})

// ================= ② apply 接线（status 视图断言） =================

test('② config 带 budget.dayLimitTokens/taskLimitTokens → manager limits 生效 + persist.enabled（logDir）', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-wire-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    logDir,
    adminToken: 'wire-admin',
    upstreams: {},
    budget: { dayLimitTokens: 2000000, taskLimitTokens: 5000 },
  })
  try {
    const { body } = await until(async () => {
      const s = await statusOf(host)
      return s.body.ok ? s : null
    })
    assert.deepEqual(body.subsystems.budget.limits, { dayLimitTokens: 2000000, taskLimitTokens: 5000 })
    assert.equal(body.subsystems.budget.persist.enabled, true, 'persistPath=logDir/budget-day.json 已接线（旁路关闭）')
    assert.ok(body.subsystems.budget.persist.loads >= 1)
  } finally {
    await stop()
    await rmRetry(logDir)
  }
})

test('② 不带 budget → limits 恒 null（零变化主断言：无限额=恒放行；logDir 在也无限额）', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-zero-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, { port: 0, logDir, adminToken: 'wire-admin', upstreams: {} })
  try {
    const { body } = await until(async () => {
      const s = await statusOf(host)
      return s.body.ok ? s : null
    })
    assert.deepEqual(body.subsystems.budget.limits, { dayLimitTokens: null, taskLimitTokens: null })
    assert.equal(body.subsystems.budget.persist.enabled, true, 'logDir 在 → persist 接线照常（与限额无关）')
    assert.equal(body.subsystems.budget.state, 'flag')
  } finally {
    await stop()
    await rmRetry(logDir)
  }
})

test('② 无 logDir → 纯内存（persist.enabled=false）', async () => {
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, { port: 0, adminToken: 'wire-admin', upstreams: {} })
  try {
    const { body } = await until(async () => {
      const s = await statusOf(host)
      return s.body.ok ? s : null
    })
    assert.equal(body.subsystems.budget.persist.enabled, false, 'logDir 未配置 = 纯内存（重启清账口径不变）')
    assert.deepEqual(body.subsystems.budget.limits, { dayLimitTokens: null, taskLimitTokens: null })
  } finally {
    await stop()
  }
})

test('② invalid budget → stderr 响亮告警（恰一行、逐键点名）且不限额（不拒启）', async () => {
  const host = fakeHost({ withWebServer: true })
  const lines = []
  const orig = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try {
    apply(host.ctx, { port: 0, adminToken: 'wire-admin', upstreams: {}, budget: { dayLimitTokens: '2000000', taskLimitTokens: 100 } })
  } finally {
    process.stderr.write = orig
  }
  const stop = async () => {
    for (const off of host.cleanups) { await off().catch(() => {}) }
  }
  try {
    const warnLines = lines.filter((l) => l.includes('budget config invalid'))
    assert.equal(warnLines.length, 1, `告警恰一行，实得：${JSON.stringify(warnLines)}`)
    assert.ok(warnLines[0].includes('dayLimitTokens'), '非法键点名')
    assert.ok(!warnLines[0].includes('taskLimitTokens'), '合法键不点名')
    const { body } = await until(async () => {
      const s = await statusOf(host)
      return s.body.ok ? s : null
    })
    assert.deepEqual(body.subsystems.budget.limits, { dayLimitTokens: null, taskLimitTokens: 100 }, '非法键忽略=不限，合法键照收')
  } finally {
    await stop()
  }
})

test('② weights 接线 → 加权记账口径生效（0.25/0.25 权重下 120 原始 tokens 记 30）', async () => {
  const up = await startFakeUpstream()
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    adminToken: 'wire-admin',
    rpm: null,
    dedup: { enabled: false },
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k' } },
    budget: { dayLimitTokens: 1000000, weights: { input: 0.25, output: 0.25 } },
  })
  try {
    const port = await gatewayPortOf()
    await chatCall(`http://127.0.0.1:${port}`, 'wire-w')
    await until(async () => {
      const s = await statusOf(host)
      return s.body.ok && s.body.subsystems.budget.day.usedTokens > 0
    })
    const { body } = await statusOf(host)
    assert.equal(body.subsystems.budget.day.usedTokens, 30, '加权 60×0.25+60×0.25=30（权重已进 manager）')
  } finally {
    await stop()
    await up.close()
  }
})

// ================= ③④ 端到端（假上游 + 真网关 + 影子/enforce） =================

test('③ 影子端到端：限额+enforce off → 过线请求自身照常完成 + BUDGET_WARN 恰一行 + bus 两事件 + 后续请求照常', async () => {
  const up = await startFakeUpstream()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-shadow-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    logDir,
    adminToken: 'wire-admin',
    rpm: null,
    dedup: { enabled: false },
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k' } },
    budget: { dayLimitTokens: 100 }, // 一发 120 ≥ 100 过线
  })
  try {
    const port = await gatewayPortOf()
    const base = `http://127.0.0.1:${port}`
    // 过线请求自身完成（影子闸门只告警不拦截）
    const r1 = await chatCall(base, 'shadow-a')
    assert.equal(r1.status, 200)
    await r1.text()
    await until(async () => {
      const s = await statusOf(host)
      return s.body.ok && s.body.subsystems.budget.state === 'pause'
    })
    const { body } = await statusOf(host)
    assert.equal(body.subsystems.budget.day.usedTokens, 120)
    assert.equal(body.subsystems.budget.limits.dayLimitTokens, 100)
    // bus：near-limit 一 + pause 一（预算频道恰两条）
    assert.equal(body.subsystems.bus.channels.budget.published, 2)
    // 后续请求照常（无闸门）——上游共被打击两次
    const r2 = await chatCall(base, 'shadow-a')
    assert.equal(r2.status, 200, '影子态不拦截')
    await r2.text()
    assert.equal(up.seen.length, 2)
    // BUDGET_WARN 恰一行（上升沿一次，不随第二次请求刷屏）
    await delay(100) // 审计 microtask flush
    const rows = await readNdjson(shellAuditFile(logDir))
    const warns = rows.filter((e) => e.event === 'BUDGET_WARN')
    assert.equal(warns.length, 1)
    assert.equal(warns[0].reason, 'day-limit')
    assert.equal(warns[0].taskId, extIdentity('shadow-a'), 'taskId=身份键（x-agentos-identity ext: 路径）')
    assert.equal(rows.filter((e) => e.event === 'BUDGET_BLOCK').length, 0, '影子态无拦截审计')
  } finally {
    await stop()
    await up.close()
    await rmRetry(logDir)
  }
})

test('④ enforce 端到端（day-limit）：过线请求自身完成（原子性）→ 下一请求 503 BUDGET_BLOCKED + Retry-After≈到午夜 + BUDGET_BLOCK 每拦一行', async () => {
  const up = await startFakeUpstream()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-enf-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    logDir,
    adminToken: 'wire-admin',
    rpm: null,
    dedup: { enabled: false },
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k' } },
    budget: { dayLimitTokens: 100 },
    budgetEnforce: true,
  })
  try {
    const port = await gatewayPortOf()
    const base = `http://127.0.0.1:${port}`
    // 第 1 发：越线请求自身照常完成（原子性——闸门只拦后续）
    const r1 = await chatCall(base, 'enf-a')
    assert.equal(r1.status, 200)
    await r1.text()
    assert.equal(up.seen.length, 1)
    await until(async () => {
      const s = await statusOf(host)
      return s.body.ok && s.body.subsystems.budget.state === 'pause'
    })
    // 第 2 发：准入前拦截（503 契约帧，上游零打击）
    const msBefore = msUntilMidnight(Date.now())
    const r2 = await chatCall(base, 'enf-a')
    const msAfter = msUntilMidnight(Date.now())
    assert.equal(r2.status, 503)
    assert.equal(r2.headers.get('x-agentos-error'), 'BUDGET_BLOCKED')
    const ra = Number(r2.headers.get('retry-after'))
    assert.ok(Number.isFinite(ra) && ra >= Math.floor(msAfter / 1000) - 1 && ra <= Math.ceil(msBefore / 1000) + 1,
      `Retry-After≈到本地午夜：头=${ra}s，窗=[${Math.floor(msAfter / 1000) - 1},${Math.ceil(msBefore / 1000) + 1}]`)
    const b2 = await r2.json()
    assert.equal(b2.error.code, 'BUDGET_BLOCKED')
    assert.ok(String(b2.error.detail).includes('day-limit'), 'verdict.reason 进 detail')
    assert.equal(up.seen.length, 1, '闸门在准入前拒绝：上游零打击')
    await delay(100)
    const rows = await readNdjson(shellAuditFile(logDir))
    const blocks = rows.filter((e) => e.event === 'BUDGET_BLOCK')
    assert.equal(blocks.length, 1, '每拦一行（此时恰拦一次）')
    assert.equal(blocks[0].reason, 'day-limit')
  } finally {
    await stop()
    await up.close()
    await rmRetry(logDir)
  }
})

test('④b enforce 端到端（task-limit）：reason 对 + pause 全局闩锁（零用量他身份同拦）', async () => {
  const up = await startFakeUpstream()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-enft-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    logDir,
    adminToken: 'wire-admin',
    rpm: null,
    dedup: { enabled: false },
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k' } },
    budget: { taskLimitTokens: 50, dayLimitTokens: 100000000 }, // 任务限额先触发
    budgetEnforce: true,
  })
  try {
    const port = await gatewayPortOf()
    const base = `http://127.0.0.1:${port}`
    const r1 = await chatCall(base, 'task-a') // 120 ≥ 50 → task-limit
    assert.equal(r1.status, 200, '过线请求自身完成')
    await r1.text()
    await until(async () => {
      const s = await statusOf(host)
      return s.body.ok && s.body.subsystems.budget.state === 'pause'
    })
    const { body } = await statusOf(host)
    assert.equal(body.subsystems.budget.pausedReason, 'task-limit')
    // 零用量他身份同拦（电源管理 = 拉闸不是熔丝；全局 pause 闩锁）
    const r2 = await chatCall(base, 'task-b')
    assert.equal(r2.status, 503)
    assert.equal(r2.headers.get('x-agentos-error'), 'BUDGET_BLOCKED')
    const b2 = await r2.json()
    assert.ok(String(b2.error.detail).includes('task-limit'), 'reason=task-limit 进 detail')
    assert.equal(up.seen.length, 1)
    await delay(100)
    const rows = await readNdjson(shellAuditFile(logDir))
    const blocks = rows.filter((e) => e.event === 'BUDGET_BLOCK')
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].reason, 'task-limit')
  } finally {
    await stop()
    await up.close()
    await rmRetry(logDir)
  }
})

// ================= ⑤ admin 热切 =================

/** admin config POST 便捷。 */
const adminPost = (port, bodyObj, token = 'hot-token') => fetch(`http://127.0.0.1:${port}/scheduler/admin/config`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
  },
  body: JSON.stringify(bodyObj),
})

test('⑤ 热切生效：POST /scheduler/admin/config {budget.dayLimitTokens} → applied + snapshot limits 变', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-hot-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0, logDir, adminToken: 'hot-token', upstreams: {},
    budget: { dayLimitTokens: 100 },
  })
  try {
    const port = await gatewayPortOf()
    const r1 = await adminPost(port, { 'budget.dayLimitTokens': 555 })
    assert.equal(r1.status, 200)
    assert.deepEqual(await r1.json(), { applied: ['budget.dayLimitTokens'], rejected: {} })
    const s1 = await statusOf(host)
    assert.equal(s1.body.subsystems.budget.limits.dayLimitTokens, 555, 'snapshot limits 立即反映')
    // 小数热切 → floor（token 为整数，applier 内 Math.floor）
    const r2 = await adminPost(port, { 'budget.taskLimitTokens': 90.9 })
    assert.equal(r2.status, 200)
    const s2 = await statusOf(host)
    assert.equal(s2.body.subsystems.budget.limits.taskLimitTokens, 90)
  } finally {
    await stop()
    await rmRetry(logDir)
  }
})

test('⑤b 非法热切值 → 207 rejected + 原值不变；无 token → 401', async () => {
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-hot2-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0, logDir, adminToken: 'hot-token', upstreams: {},
    budget: { dayLimitTokens: 100 },
  })
  try {
    const port = await gatewayPortOf()
    // 无 token 401（写在改值前，防误配污染断言）
    const r0 = await adminPost(port, { 'budget.dayLimitTokens': 1 }, null)
    assert.equal(r0.status, 401)
    await r0.text()
    // 非法值（负数/0/字符串/NaN）→ 207 + 原值不变（NaN 经 JSON 序列化为 null）
    for (const bad of [-5, 0, '2000', null]) {
      const r = await adminPost(port, { 'budget.dayLimitTokens': bad })
      assert.equal(r.status, 207, `bad=${JSON.stringify(bad)}`)
      const body = await r.json()
      assert.match(String(body.rejected['budget.dayLimitTokens']), /positive finite/)
    }
    const s = await statusOf(host)
    assert.equal(s.body.subsystems.budget.limits.dayLimitTokens, 100, '原值不变')
  } finally {
    await stop()
    await rmRetry(logDir)
  }
})

test('⑤c pause 中热切升额不复活：升额后仍拦（唯一恢复路径=日切）；影子态也恒注册（enforce 之外可用）', async () => {
  const up = await startFakeUpstream()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-hot3-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    logDir,
    adminToken: 'hot-token',
    rpm: null,
    dedup: { enabled: false },
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k' } },
    budget: { dayLimitTokens: 100 },
    budgetEnforce: true,
  })
  try {
    const port = await gatewayPortOf()
    const base = `http://127.0.0.1:${port}`
    const r1 = await chatCall(base, 'hot-a') // 120 ≥ 100 → pause
    assert.equal(r1.status, 200)
    await r1.text()
    await until(async () => {
      const s = await statusOf(host)
      return s.body.ok && s.body.subsystems.budget.state === 'pause'
    })
    const r2 = await chatCall(base, 'hot-a')
    assert.equal(r2.status, 503)
    await r2.text()
    // 热切升额：applied，但 pause 不解除（setLimits 只改限额字段不触碰状态机）
    const rh = await adminPost(port, { 'budget.dayLimitTokens': 999999999 })
    assert.equal(rh.status, 200)
    await rh.text()
    const s = await statusOf(host)
    assert.equal(s.body.subsystems.budget.state, 'pause', '升额不解除 pause')
    assert.equal(s.body.subsystems.budget.limits.dayLimitTokens, 999999999)
    const r3 = await chatCall(base, 'hot-a')
    assert.equal(r3.status, 503, '升额后 check 仍 false（日切才恢复）')
    await r3.text()
    assert.equal(up.seen.length, 1)
  } finally {
    await stop()
    await up.close()
    await rmRetry(logDir)
  }
})

test('⑤d budgetAdminIo `?.` 防：client 形状（无 registerAdminApplier）注册不抛；applier 值语义逐条（正数 floor/非法 throw/setLimits 落账）', () => {
  // client 形状（admissionGateIo ①c 先例）
  const clientLike = { port: 1, mode: 'client', close: async () => {} }
  assert.doesNotThrow(() => budgetAdminIo.register(clientLike, new BudgetManager()))
  // 间谍网关：捕获注册的两键 applier，直驱核值语义
  const appliers = new Map()
  const spyGw = { registerAdminApplier: (key, fn) => appliers.set(key, fn) }
  const m = new BudgetManager({ now: () => 1 })
  budgetAdminIo.register(spyGw, m)
  assert.deepEqual([...appliers.keys()].sort(), ['budget.dayLimitTokens', 'budget.taskLimitTokens'])
  // 正数 → floor + setLimits 落账（snapshot 立即反映）
  appliers.get('budget.dayLimitTokens')(200.9)
  appliers.get('budget.taskLimitTokens')(50.2)
  assert.deepEqual(m.snapshot().limits, { dayLimitTokens: 200, taskLimitTokens: 50 })
  // 非法值逐类 throw（网关侧 207 rejected、原值不变）
  for (const bad of [-5, 0, NaN, Infinity, '2000', null, true]) {
    assert.throws(() => appliers.get('budget.dayLimitTokens')(bad), /positive finite/, `bad=${String(bad)}`)
    assert.throws(() => appliers.get('budget.taskLimitTokens')(bad), /positive finite/, `bad=${String(bad)}`)
  }
  assert.deepEqual(m.snapshot().limits, { dayLimitTokens: 200, taskLimitTokens: 50 }, 'throw 后原值不变')
})

// ================= ⑥ 日切恢复 + WARN 闩锁清除（注入时钟直驱） =================

test('⑥ 影子闩锁跨日切清除：过线告警恰一次 → 跨午夜恢复 allowed 清闩 → 再超限再告（上升沿重武装）', () => {
  const before = new Date()
  before.setHours(23, 0, 0, 0)
  let t = before.getTime()
  const m = new BudgetManager({ now: () => t, dayLimitTokens: 100 })
  const audit = captureAudit()
  const published = []
  const warn = createShadowBudgetCheck({
    budget: m,
    audit,
    publish: (channel, type, data) => published.push({ channel, type, data }),
    log: () => {},
  })
  // 过线：告警恰一次（第二次静默——闩锁）
  m.record('sess:x', usage(60, 60)) // 120 ≥ 100
  warn('sess:x')
  warn('sess:x')
  assert.equal(audit.rows.length, 1)
  assert.equal(published.length, 1)
  assert.equal(published[0].channel, 'budget')
  assert.equal(published[0].type, 'near-limit')
  assert.equal(audit.rows[0].day.day, localDayKey(t))
  // 跨午夜：惰性日切清零 → allowed → 闩锁清除（恢复侧零输出）
  t += 2 * 60 * 60 * 1000
  warn('sess:x')
  assert.equal(audit.rows.length, 1, '恢复侧零输出')
  assert.equal(published.length, 1)
  // 再超限：上升沿重武装 → 再告恰一次（新一天第二次告警）
  m.record('sess:x', usage(60, 60))
  warn('sess:x')
  warn('sess:x')
  assert.equal(audit.rows.length, 2, '日切后再告（闩锁已清除）')
  assert.equal(published.length, 2)
  assert.equal(audit.rows[1].task.usedTokens, 120, '新一天台账从零重算')
})

// ================= ⑦ setLimits 直测 =================

test('⑦ setLimits：undefined 键 no-op；null 显式不限；非法值（≤0/NaN/Infinity）兜底不限', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 100, taskLimitTokens: 50 })
  m.setLimits({})
  assert.deepEqual(m.snapshot().limits, { dayLimitTokens: 100, taskLimitTokens: 50 }, 'undefined 键 no-op')
  m.setLimits({ dayLimitTokens: null })
  assert.equal(m.snapshot().limits.dayLimitTokens, null, 'null = 显式不限额')
  assert.equal(m.snapshot().limits.taskLimitTokens, 50)
  m.setLimits({ taskLimitTokens: -1 })
  assert.equal(m.snapshot().limits.taskLimitTokens, null, '非法值 → limitOrNull 兜底不限')
  m.setLimits({ dayLimitTokens: NaN })
  assert.equal(m.snapshot().limits.dayLimitTokens, null)
  m.setLimits({ dayLimitTokens: Infinity })
  assert.equal(m.snapshot().limits.dayLimitTokens, null)
  m.setLimits({ dayLimitTokens: 0 })
  assert.equal(m.snapshot().limits.dayLimitTokens, null)
})

test('⑦b setLimits：weights 不受影响；snapshot limits 立即反映；降额不回溯闩锁（下一次 check 才 trip）；升额不解除 pause', () => {
  const m = new BudgetManager({ now: () => 1, dayLimitTokens: 10000, weights: { input: 2 } })
  m.record('sess:a', usage(30, 10)) // 加权 30×2+10×1=70
  const wBefore = m.snapshot().weights
  m.setLimits({ dayLimitTokens: 60 })
  assert.deepEqual(m.snapshot().weights, wBefore, 'weights 刻意不在 seam 内（日中改口径毁对账单位）')
  assert.equal(m.snapshot().day.usedTokens, 70)
  assert.equal(m.snapshot().limits.dayLimitTokens, 60, 'snapshot 立即反映')
  assert.equal(m.snapshot().state, 'flag', '降额到已用以下不回溯闩锁')
  assert.equal(m.check('sess:a').allowed, false, '下一次 check 才自然 trip')
  assert.equal(m.snapshot().state, 'pause')
  // 升额不解除 pause（唯一恢复路径=日切）
  m.setLimits({ dayLimitTokens: 100000 })
  assert.equal(m.check('sess:a').allowed, false, '升额后 check 仍 false')
  assert.equal(m.snapshot().state, 'pause')
  assert.equal(m.snapshot().trips, 1, 'trips 计数不清')
})

// ================= ⑧ persistPath 行为（旁路关闭） =================

test('⑧ persistPath 行为：logDir 配置 → 请求记账落 budget-day.json（重启清账绕限额旁路已关）', async () => {
  const up = await startFakeUpstream()
  const logDir = await mkdtemp(join(tmpdir(), 'agentos-blc-persist-'))
  const host = fakeHost({ withWebServer: true })
  const stop = bootApply(host, {
    port: 0,
    logDir,
    adminToken: 'wire-admin',
    rpm: null,
    dedup: { enabled: false },
    upstreams: { up1: { baseUrl: `http://127.0.0.1:${up.port}`, apiKey: 'k' } },
    budget: { dayLimitTokens: 100 },
  })
  try {
    const port = await gatewayPortOf()
    const r1 = await chatCall(`http://127.0.0.1:${port}`, 'persist-a')
    assert.equal(r1.status, 200)
    await r1.text()
    await until(async () => {
      const s = await statusOf(host)
      return s.body.ok && s.body.subsystems.budget.day.usedTokens > 0
    })
    const raw = JSON.parse(await readFile(join(logDir, 'budget-day.json'), 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(raw.day, localDayKey(Date.now()))
    assert.equal(raw.dayUsedTokens, 120, '当日台账已落盘（重启后 loadExisting 续账，超限不复零）')
    assert.deepEqual(Object.keys(raw.tasks), [extIdentity('persist-a')])
  } finally {
    await stop()
    await up.close()
    await rmRetry(logDir)
  }
})
