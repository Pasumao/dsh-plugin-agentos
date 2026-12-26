/**
 * tests/compat/llm-error-fromfailure.test.mjs — P2-2（dsh 0.2.2-alpha.2 前向兼容）
 * LlmError 自定义码双路径机检。
 *
 * 官方依据（kb/extra/upgrade-guide/v0.2.2-alpha.2/llm-error-builtin-codes +
 * kb/site/develop/practice/llm-adapter.md）：0.2.2 起 `new LlmError` 只收内置码
 * （BuiltinLlmFailureCode），自定义码走 `LlmError.fromFailure({ message, code,
 * ...facts }, { cause })`；LlmFailure 形状 = message/code 必填 + status/
 * providerRetryAfterMs/requestId/offloadImages 可选事实。
 *
 * 本插件 mix adapter 特性探测：fromFailure 在场走官方静态工厂，缺席（0.2.1
 * 宿主）走现构造器。本文件以假 LlmError 类模拟两版本，断言四个 MIX_* 自定义码
 * 在两路径下 code/message/failure/instanceof 完全一致，且 ABORTED 内置码恒走
 * 构造器（不经 fromFailure）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMixAdapter } from '../../dist/mix/adapter.js'
import { MIX_PROVIDER_ID, MIX_AUTO_MODEL_ID } from '../../dist/mix/store.js'
import { LlmError as RealLlmError } from '@deepseek-ai/dsh-llm'

/** 前提锚：devDep 钉 0.3.0-rc.5——真 LlmError 带静态 fromFailure（换 devDep 时本断言响亮提醒复核；v0.23.0 对齐 rc.5 时已复核在场）。 */
test('P2-2 前提锚：0.3.0-rc.5 真 LlmError 有静态 fromFailure', () => {
  assert.equal(typeof RealLlmError.fromFailure, 'function')
})

/** 假 dsh-llm 运行时面（withFromFailure 切换两版本形态）。 */
function makeRt(withFromFailure) {
  const ffCalls = []
  class FakeLlmError extends Error {
    constructor(message, code, options) {
      super(message, options)
      this.name = 'LlmError'
      this.code = code
      this.failure = Object.freeze({ message, code })
    }
  }
  if (withFromFailure) {
    // 官方语义：以同一 LlmFailure 事实构造同一 LlmError 类（实例 instanceof 不变）。
    FakeLlmError.fromFailure = (failure, options) => {
      ffCalls.push({ failure, options })
      return new FakeLlmError(failure.message, failure.code, options)
    }
  }
  class FakeLlmAdapter {}
  return { rt: { LlmAdapter: FakeLlmAdapter, LlmError: FakeLlmError }, FakeLlmError, ffCalls }
}

function makeDeps(overrides = {}) {
  const upstreams = new Map([
    ['glm-main', {
      provider: 'glm-main', displayName: 'GLM', baseUrl: 'https://x',
      models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
      autoModel: 'glm-5.3', concurrency: 2, enabled: true,
    }],
    ['qwen', {
      provider: 'qwen', displayName: 'Qwen', baseUrl: null,
      models: [{ id: 'qwen-max', name: 'Qwen-Max' }],
      autoModel: null, concurrency: 1, enabled: false,
    }],
  ])
  const scheduler = {
    bind() {}, resolveBinding: () => null, pickAuto: (ps) => ps[0] ?? null,
    acquire: async () => {}, release() {}, markStart() {}, markDone() {},
  }
  const deps = {
    upstreams: () => upstreams,
    scheduler,
    llmStream: () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })(),
    stderr: () => {},
    ...overrides,
  }
  return { deps, upstreams }
}

const BASE = { provider: MIX_PROVIDER_ID, model: MIX_AUTO_MODEL_ID, messages: [] }

const collect = (adapter, options) => (async () => {
  const out = []
  for await (const c of adapter.stream(options)) out.push(c)
  return out
})()

/** 四自定义码 + 排队中止的触发场景（每场景两路径各跑一次比对形状）。 */
const SCENARIOS = [
  {
    name: 'MIX_TARGET_DISABLED（显式选中已禁用上游）',
    code: 'MIX_TARGET_DISABLED',
    message: '混合上游 "qwen" 已在 AgentOS 面板禁用',
    options: { ...BASE, model: 'qwen/qwen-max' },
  },
  {
    name: 'MIX_NO_MODEL（显式模型未中任何上游）',
    code: 'MIX_NO_MODEL',
    message: '混合通道目录中没有模型 "gone/model"（上游可能已移除/改名/禁用）——请在模型选择器重新选择',
    options: { ...BASE, model: 'gone/model' },
  },
  {
    name: 'MIX_NO_UPSTREAM（全禁用 auto）',
    code: 'MIX_NO_UPSTREAM',
    message: '混合通道没有启用的上游（在 AgentOS 面板「上游」页导入/启用）',
    options: { ...BASE },
    mutate: ({ upstreams }) => { for (const u of upstreams.values()) u.enabled = false },
  },
  {
    name: 'MIX_NO_MODEL（auto 落点上游模型表为空）',
    code: 'MIX_NO_MODEL',
    message: '混合上游 "glm-main" 没有可用模型（导入为空），无法执行智能调度请求',
    options: { ...BASE },
    mutate: ({ upstreams }) => {
      const u = upstreams.get('glm-main')
      u.models = []
      u.autoModel = null
      upstreams.get('qwen').enabled = false
    },
  },
  {
    name: 'MIX_SELF_REFERENCE（委托自身防护）',
    code: 'MIX_SELF_REFERENCE',
    message: '混合通道不能委托自身（自引用防护）',
    options: { ...BASE, model: `${MIX_PROVIDER_ID}/x` },
    mutate: ({ upstreams }) => {
      upstreams.set(MIX_PROVIDER_ID, {
        provider: MIX_PROVIDER_ID, displayName: 'self', baseUrl: null,
        models: [{ id: 'x', name: 'x' }], autoModel: null, concurrency: 1, enabled: true,
      })
    },
  },
  {
    name: 'MIX_NO_UPSTREAM（等位 flush：acquire 拒绝翻译契约码）',
    code: 'MIX_NO_UPSTREAM',
    message: '上游已移除，等位请求中止',
    options: { ...BASE },
    deps: { scheduler: {
      bind() {}, resolveBinding: () => null, pickAuto: () => 'glm-main',
      acquire: async () => { throw new Error('上游已移除，等位请求中止') },
      release() {}, markStart() {}, markDone() {},
    } },
  },
]

/** 单路径跑一场景，返回错误 observable 形状 + fromFailure 调用记录。 */
async function runScenario(sc, withFromFailure) {
  const { rt, FakeLlmError, ffCalls } = makeRt(withFromFailure)
  const made = makeDeps(sc.deps ?? {})
  sc.mutate?.(made)
  const adapter = createMixAdapter(made.deps, rt)
  let err = null
  try { await collect(adapter, sc.options) } catch (e) { err = e }
  assert.ok(err !== null, `${sc.name} 必须抛错`)
  assert.ok(err instanceof FakeLlmError, `${sc.name} instanceof 本路径 LlmError 类`)
  assert.equal(err.name, 'LlmError')
  assert.equal(err.code, sc.code)
  assert.equal(err.message, sc.message)
  assert.deepEqual(err.failure, { message: sc.message, code: sc.code })
  if (withFromFailure) {
    assert.equal(ffCalls.length, 1, `${sc.name} 自定义码必须恰经一次 fromFailure`)
    assert.deepEqual(ffCalls[0].failure, { message: sc.message, code: sc.code }, 'failure 事实只含 message/code（本层无附加事实）')
    assert.equal(ffCalls[0].options, undefined)
  } else {
    assert.equal(ffCalls.length, 0)
  }
  return { name: err.name, code: err.code, message: err.message, failure: { ...err.failure } }
}

for (const sc of SCENARIOS) {
  test(`P2-2 ${sc.name}：fromFailure 在场/缺席两路径错误形状完全一致`, async () => {
    const legacy = await runScenario(sc, false) // 0.2.1-rc.5：构造器路径
    const modern = await runScenario(sc, true) // 0.2.2+：fromFailure 路径
    assert.deepEqual(modern, legacy, '两路径 code/message/failure/name 必须逐字段一致')
  })
}

test('P2-2 ABORTED 内置码：fromFailure 在场也恒走构造器（分发前中止）', async () => {
  const { rt, FakeLlmError, ffCalls } = makeRt(true)
  const { deps } = makeDeps()
  const adapter = createMixAdapter(deps, rt)
  let err = null
  try { await collect(adapter, { ...BASE, signal: { aborted: true } }) } catch (e) { err = e }
  assert.ok(err instanceof FakeLlmError)
  assert.equal(err.code, 'ABORTED')
  assert.equal(err.message, '分发前已中止')
  assert.equal(ffCalls.length, 0, '内置码不得经 fromFailure')
})

test('P2-2 ABORTED 内置码：排队中中止同样走构造器且名额归还', async () => {
  const { rt, FakeLlmError, ffCalls } = makeRt(true)
  const signal = { aborted: false }
  let released = 0
  const { deps } = makeDeps({ scheduler: {
    bind() {}, resolveBinding: () => null, pickAuto: () => 'glm-main',
    acquire: async () => { signal.aborted = true }, // 等位期间用户中止
    release() { released += 1 }, markStart() {}, markDone() {},
  } })
  const adapter = createMixAdapter(deps, rt)
  let err = null
  try { await collect(adapter, { ...BASE, signal }) } catch (e) { err = e }
  assert.ok(err instanceof FakeLlmError)
  assert.equal(err.code, 'ABORTED')
  assert.equal(err.message, '排队中已中止')
  assert.equal(released, 1, '中止必须归还名额')
  assert.equal(ffCalls.length, 0)
})

test('P2-2 真 0.3.0-rc.5 LlmError 端到端回归：instanceof/code/failure 与既有契约一致', async () => {
  // 不造假件——直接用 devDep 真类跑一遍（现宿主形态的端到端锚；
  // fromFailure 在场 ⇒ 自定义码实际走官方静态工厂路径）。
  const { deps, upstreams } = makeDeps()
  for (const u of upstreams.values()) u.enabled = false
  const adapter = createMixAdapter(deps, { LlmAdapter: class {}, LlmError: RealLlmError })
  await assert.rejects(
    collect(adapter, BASE),
    (e) => e instanceof RealLlmError && e.code === 'MIX_NO_UPSTREAM'
      && e.failure.code === 'MIX_NO_UPSTREAM' && e.failure.message === e.message,
  )
})