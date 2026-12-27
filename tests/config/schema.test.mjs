/**
 * schema.test.mjs — P2-4 配置体系官方化：Config 契约 + 双层等价性回归。
 *
 * 官方依据（KB 只读参考 + 宿主包实证）：
 *  - develop/basic/config.md：插件必须导出同名 Config schema（Standard Schema），
 *    cordis 加载链 resolveConfig 调 `Config['~standard'].validate(config)`，输出喂 apply。
 *  - reference/subsystems/settings.md + cookbook/adding-a-settings-card.md：
 *    SettingsForms 只认带 toJSON 的 schemastery schema，只投影 meta.volatile 字段，
 *    role('secret') 脱敏——故 volatile/secret 元数据是设置页接入的契约面。
 *  - schemastery 3.18.5 lib/index.mjs 实证：构造器给 object/dict 自动设
 *    meta.default={}、array 设 []（defineMethod）⇒ 本 schema 全部复合节点显式
 *    extra('default', undefined) 压掉自动默认，否则缺席键被物化成空壳（漂移）。
 *
 * 双层契约锁定：schema 只做形状层（loose 宽解析 + 元数据），缺省/域防御/拒启机检/
 * 告警文案的唯一事实源仍是 normalizeConfig（§14.1，selfcheck 锁着）。本文件用
 * 17 组输入矩阵逐字比对「direct normalizeConfig」vs「normalizeConfig(unwrap(Config))」
 * 的终值 + 错误消息 + stderr 告警三维等价——任何一层语义漂移当场炸红。
 *
 * 运行：`node --test tests/config/schema.test.mjs`（需先 npm run build）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, unwrapVolatileConfig, isVolatileRef } from '../../dist/gateway/schema.js'
import { normalizeConfig } from '../../dist/gateway/config.js'

/** 捕获 fn 期间的 stderr 行 + 返回值/错误（告警文案逐字比对用）。 */
function capture(fn) {
  const warns = []
  const orig = process.stderr.write
  process.stderr.write = (chunk) => { warns.push(String(chunk)); return true }
  try {
    return { value: fn(), error: null, warns }
  } catch (e) {
    return { value: null, error: String(e?.message ?? e), warns }
  } finally {
    process.stderr.write = orig
  }
}

// ---- 1) Standard Schema 契约形状（cordis resolveConfig 消费面）----

test('P2-4: Config 满足 Standard Schema v1 契约（~standard.validate 返回 {value}）', () => {
  assert.equal(typeof Config, 'function', 'Config 必须是可调用的 schema（不是普通对象）')
  const std = Config['~standard']
  assert.equal(std.version, 1)
  assert.equal(std.vendor, 'schemastery')
  assert.equal(typeof std.validate, 'function')
  const r = std.validate({ port: 8391 })
  assert.ok(!r.issues, '合法输入不得有 issues')
  assert.equal(r.value.port, 8391)
})

test('P2-4: 形状层 loose 宽解析——脏输入永不拒启（拒启机检单源 normalizeConfig）', () => {
  for (const dirty of ['garbage', null, undefined, 42, { upstreams: { bad: 'str' }, retry: { maxTotalAttempts: 7 }, port: 'x' }]) {
    const r = Config['~standard'].validate(dirty)
    assert.ok(!r.issues, `脏输入 ${JSON.stringify(dirty)} 形状层必须放行（loose），拒启交 normalizeConfig`)
  }
})

test('P2-4: toJSON 契约（SettingsForms schema(entry) 只认带 toJSON 的 schemastery）', () => {
  assert.equal(typeof Config.toJSON, 'function')
  const j = JSON.parse(JSON.stringify(Config))
  assert.ok(j.uid && j.refs, 'toJSON 产出 uid+refs 引用表（schemastery 序列化协议）')
  const root = j.refs[j.uid]
  assert.equal(root.type, 'object')
  assert.equal(Object.keys(root.dict).length, 19, '19 个声明键（port/adminToken/logDir + 16 volatile 面；v0.24.0 +execmem 域）')
  // 引用表可解析：upstreams dict → volatile 标记随 JSON 出门（设置页投影依据）。
  const up = j.refs[root.dict.upstreams]
  assert.equal(up.type, 'dict')
  assert.equal(up.meta.volatile, true)
  const entry = j.refs[up.inner]
  assert.equal(j.refs[entry.dict.apiKey].meta.role, 'secret')
})

// ---- 2) volatile / secret 元数据（设置页投影 + 脱敏契约面）----

const VOLATILE_KEYS = [
  'upstreams', 'pools', 'routing', 'rpm', 'rpmBurst', 'circuit', 'aimd', 'gateway',
  'retry', 'cacheTelemetry', 'dedup', 'console', 'usageInjection', 'identity', 'audit',
  'execmem', // v0.24.0：execmem 配置域整表 volatile（设置页可调；生效语义 §14.3 重启/重载）
]

test('P2-4: 16 个用户可调键标 volatile（进设置表单）；port/adminToken/logDir 保持普通字段', () => {
  for (const key of VOLATILE_KEYS) {
    assert.equal(Config.dict[key].meta.volatile, true, `${key} 必须 volatile（SettingsForms 只投影 volatile 字段）`)
  }
  for (const key of ['port', 'adminToken', 'logDir']) {
    assert.ok(!Config.dict[key].meta.volatile, `${key} 是普通字段（改值走插件重载，§14.1；不进表单）`)
  }
})

test('P2-4: 秘密字段 role(secret)——adminToken 与 per-upstream apiKey 脱敏', () => {
  assert.equal(Config.dict.adminToken.meta.role, 'secret')
  assert.equal(Config.dict.upstreams.inner.dict.apiKey.meta.role, 'secret')
  // apiKeyEnv 只存环境变量名，不是秘密（§14.2）——不得误标。
  assert.ok(!Config.dict.upstreams.inner.dict.apiKeyEnv.meta.role)
})

test('P2-4: Config 输出的 volatile 键是 cosmokit 稳定引用（get + write 符号协议）', () => {
  const out = Config({ gateway: { concurrency: 3 }, upstreams: { g: { baseUrl: 'https://x', apiKeyEnv: 'K' } } })
  assert.ok(isVolatileRef(out.gateway), 'gateway 整表 volatile ⇒ 稳定引用')
  assert.ok(isVolatileRef(out.upstreams))
  assert.equal(typeof out.gateway.get, 'function')
  assert.equal(out.gateway.get().concurrency, 3)
  assert.ok(!isVolatileRef(out.port), 'port 普通字段不是引用')
  assert.equal(unwrapVolatileConfig(out).gateway.concurrency, 3, 'unwrap 解包成快照')
})

// ---- 3) 形状层不物化（extra('default', undefined) 压构造器自动默认）----

test('P2-4: 缺席复合键不物化——retry/apiKeyEnvs/rewrite/upstreams 缺席保持缺席', () => {
  const out = unwrapVolatileConfig(Config({ upstreams: { g: { baseUrl: 'https://x', apiKeyEnv: 'K' } } }))
  const entry = out.upstreams.g
  assert.ok(!('retry' in entry), '缺席 retry 不得被物化成 {retryableCodes:[]}（构造器默认 {} 漂移回归）')
  assert.ok(!('apiKeyEnvs' in entry), '缺席 apiKeyEnvs 不得被物化成 []')
  assert.ok(!('rewrite' in entry), '缺席 rewrite 不得被物化成 {}')
  const empty = unwrapVolatileConfig(Config({}))
  assert.ok(!('upstreams' in empty) || empty.upstreams === undefined, '缺席 upstreams 表不物化成 {}')
})

test('P2-4: 非法 dict entry 回退 undefined（不被 loose 物化成空壳 entry）', () => {
  const out = unwrapVolatileConfig(Config({ upstreams: { bad: 'not-an-object', ok: { baseUrl: 'https://x', apiKeyEnv: 'K' } } }))
  assert.ok(out.upstreams.bad === undefined, '非对象 entry 必须回退 undefined（normalizeConfig 照旧跳过）')
  assert.equal(out.upstreams.ok.baseUrl, 'https://x')
})

test('P2-4: 未声明键原样透传（gateway.deadlineMs 旧键兼容映射 + 响亮告警不变）', () => {
  const out = unwrapVolatileConfig(Config({ gateway: { deadlineMs: 25000, admissionTimeoutMs: 5000 } }))
  assert.equal(out.gateway.deadlineMs, 25000, '未声明键必须透传（object 非 strict 合并）')
  const layered = capture(() => normalizeConfig(out))
  assert.ok(layered.warns.some((w) => w.includes('deadlineMs')), '旧键告警经双层仍触发')
})

// ---- 4) 双层等价性矩阵（终值 + 错误消息 + stderr 告警三维逐字比对）----

const MATRIX = [
  ['empty', {}],
  ['undefined-root', undefined],
  ['string-root', 'garbage'],
  ['null-root', null],
  ['full', {
    port: 9000, adminToken: 'tok', logDir: 'logs',
    upstreams: {
      glm: { baseUrl: 'https://a', apiKeyEnv: 'K', apiKey: 'sk', apiKeyEnvs: ['A', 'B'], retry: { maxRetries: 2, retryableCodes: [500, 'x'] }, rpm: 60, rpmBurst: 5, defaultPriority: 'high', class: 'big', rewrite: { from: '/v4', to: '/v5' }, baseConcurrency: 3, killAfterMs: 90000, drainMs: 5000 },
      blind: { baseUrl: 'https://b', apiKeyEnv: 'K2' },
    },
    pools: { p: { members: ['glm', 'blind'], class: 'big', affinity: 'session-chain', prefixBytes: 256, loadMargin: 0.5, boundedLoad: 2, persistPath: 'bind.json' } },
    routing: { escalateAfterRetries: 3, workStealMaxShare: 0.5 },
    rpm: 120, rpmBurst: 10,
    circuit: { windowMs: 1000, failRatio: 0.5, openMs: 2000 },
    aimd: { successStreak: 3, latencyTargetMs: null, settlementMs: 100 },
    gateway: { concurrency: 3, admissionTimeoutMs: 1000, queueHardCapMs: 2000, watchdogMs: 3000, drainMs: 4000, queueDeadlineMode: 'adaptive', policy: 'filler', reserveSlotForHigh: true, queueFullRatio: 0.5, queueMax: 8, minConcurrency: 1, maxConcurrency: 6, maxResponseBytes: 1024 },
    retry: { gate1MaxAttempts: 2, maxTotalAttempts: 5, absorb429Max: 1 },
    cacheTelemetry: { bucketMs: 100, bucketCount: 10, dropRatio: 0.1, minSamples: 2 },
    dedup: { enabled: false, windowMs: 500 },
    console: { maxJobs: 4, resultRetentionH: 2, archiveBlockMaxMs: 100 },
    usageInjection: 'auto', identity: { mode: 'header' }, audit: { maxFileBytes: null },
  }],
  ['bad-entry', { upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', retry: { maxRetries: 2, retryableCodes: [500, 'x'] } }, bad: 'not-an-object' } }],
  ['pool-mixed-members', { pools: { p: { members: ['glm', 5] } }, upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K' } } }],
  ['reject-total', { retry: { maxTotalAttempts: 7 } }],
  ['reject-gate1', { retry: { gate1MaxAttempts: 9, maxTotalAttempts: 5 } }],
  ['reject-hardcap', { gateway: { admissionTimeoutMs: 5000, queueHardCapMs: 1000 } }],
  ['reject-pool-member', { pools: { p: { members: ['ghost'] } }, upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K' } } }],
  ['explicit-nulls', { rpm: null, rpmBurst: null, aimd: { latencyTargetMs: null }, upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', rpm: null, rpmBurst: null } } }],
  // 响亮忽略型键全非法（成功路径）：告警文案必须逐字保持（any 透传保告警）。
  ['warn-keys-success', {
    upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', baseConcurrency: 'x', killAfterMs: -5, drainMs: 'y' } },
    gateway: { policy: 'bogus', maxResponseBytes: -1 },
    usageInjection: 'bogus', identity: { mode: 'bogus' }, audit: { maxFileBytes: 'bogus' },
  }],
  // 旧键 deadlineMs 兼容映射触发 hardcap 拒启（双层同拒）。
  ['warn-keys-legacy-reject', {
    upstreams: { glm: { baseUrl: 'https://x', apiKeyEnv: 'K', baseConcurrency: 'x', killAfterMs: -5, drainMs: 'y' } },
    gateway: { policy: 'bogus', maxResponseBytes: -1, deadlineMs: 777 },
    usageInjection: 'bogus', identity: { mode: 'bogus' }, audit: { maxFileBytes: 'bogus' },
  }],
  ['dirty-tables', { upstreams: 'not-object', pools: 42 }],
  ['wrong-scalars', { upstreams: { glm: { baseUrl: 123, apiKeyEnv: null, rpm: 'x', retry: 'x', apiKeyEnvs: 'x', rewrite: 5, defaultPriority: 9, class: [] } }, gateway: { concurrency: 'x', reserveSlotForHigh: 'yes', queueDeadlineMode: 3 }, port: 'x', adminToken: 5, logDir: {} }],
  ['dirty-entries', { upstreams: { a: null, b: 5, c: [], d: { baseUrl: 'https://ok', apiKeyEnv: 'K' } }, pools: { x: 'str', y: { members: 'not-array' } } }],
]

test('P2-4: 双层等价矩阵——17 组输入终值/错误/告警逐字一致（normalizeConfig 语义零漂移）', () => {
  for (const [name, raw] of MATRIX) {
    // structuredClone 隔离每轮输入（schemastery property() 可能原地写 adapted）。
    const direct = capture(() => normalizeConfig(structuredClone(raw)))
    const layered = capture(() => normalizeConfig(unwrapVolatileConfig(Config(structuredClone(raw)))))
    assert.equal(JSON.stringify(layered.value), JSON.stringify(direct.value), `[${name}] 终值漂移`)
    assert.equal(layered.error, direct.error, `[${name}] 拒启行为漂移`)
    assert.deepEqual(layered.warns, direct.warns, `[${name}] stderr 告警文案漂移`)
  }
  // 矩阵覆盖度自检：拒启 5 条 + 成功路径告警组必须真的走到对应分支。
  const rejects = MATRIX.filter(([, raw]) => capture(() => normalizeConfig(structuredClone(raw))).error !== null)
  assert.ok(rejects.length >= 5, '矩阵必须覆盖全部五条拒启机检')
  const warnSuccess = capture(() => normalizeConfig(structuredClone(MATRIX.find(([n]) => n === 'warn-keys-success')[1])))
  assert.equal(warnSuccess.error, null)
  assert.ok(warnSuccess.warns.length >= 7, '响亮忽略型键告警必须逐键触发（any 透传保告警）')
})

test('P2-4: 拒启机检单源 normalizeConfig——schema 放行违规值，双层仍响亮拒启（§5.12）', () => {
  const r = Config['~standard'].validate({ retry: { maxTotalAttempts: 7 } })
  assert.ok(!r.issues, '形状层不做不变量机检')
  assert.throws(
    () => normalizeConfig(unwrapVolatileConfig(Config({ retry: { maxTotalAttempts: 7 } }))),
    /total-attempt invariant/,
    '双层路径拒启文案与 direct 逐字一致',
  )
})

// ---- 5) unwrapVolatileConfig / isVolatileRef 零依赖结构协议 ----

test('P2-4: isVolatileRef 结构探测（Symbol.for 全局注册表，跨 cosmokit 副本可识别）', () => {
  const WRITE = Symbol.for('cosmokit.volatile.write')
  const fake = Object.freeze({ get: () => ({ a: 1 }), [WRITE]: () => {} })
  assert.ok(isVolatileRef(fake))
  assert.ok(!isVolatileRef({ get: () => 1 }), '只有 get 没有 write 符号 ≠ volatile（防误判普通对象）')
  assert.ok(!isVolatileRef(null))
  assert.ok(!isVolatileRef(undefined))
  assert.ok(!isVolatileRef(42))
  assert.ok(!isVolatileRef('str'))
  assert.ok(!isVolatileRef({}))
})

test('P2-4: unwrapVolatileConfig 递归解包（嵌套引用/数组/对象），裸 config 原样克隆通过', () => {
  const WRITE = Symbol.for('cosmokit.volatile.write')
  const ref = (v) => Object.freeze({ get: () => v, [WRITE]: () => {} })
  const input = { gateway: ref({ concurrency: ref(3) }), upstreams: ref({ g: { baseUrl: 'https://x', retry: ref({ maxRetries: 2 }) } }), arr: [ref(1), { nested: ref('s') }], plain: null, num: 5 }
  const out = unwrapVolatileConfig(input)
  assert.deepEqual(out, { gateway: { concurrency: 3 }, upstreams: { g: { baseUrl: 'https://x', retry: { maxRetries: 2 } } }, arr: [1, { nested: 's' }], plain: null, num: 5 })
  // 裸对象（测试/假宿主/无 schema 宿主直调 apply 形态）：值逐字不变。
  const bare = { port: 8391, upstreams: { t: { baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'NOPE' } }, retry: { maxTotalAttempts: 5 } }
  assert.deepEqual(unwrapVolatileConfig(bare), bare)
  assert.deepEqual(unwrapVolatileConfig(null), null)
  assert.deepEqual(unwrapVolatileConfig(undefined), undefined)
  assert.deepEqual(unwrapVolatileConfig(7), 7)
})