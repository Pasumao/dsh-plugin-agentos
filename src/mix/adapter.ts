/**
 * mix/adapter.ts — 「AgentOS 混合通道」虚拟 provider（v0.20.0）。
 *
 * 经 ctx.llm.registerAdapter(['agentos-mix'], adapter) 注册进 dsh llm 注册表：
 * 会话右下角模型选择器自动多出「AgentOS 混合通道」分组——
 *   - `auto`          = 智能调度（在启用上游间按余量选源，优先会话绑定）；
 *   - `<route>/<模型>` = 选中即把当前会话绑定到该 route 上游。
 *
 * 执行 = 进程内委托 ctx.llm.stream（仅改写 provider/model，其余字段原样透传）：
 * 协议转换、key resolve、重试全部复用 dsh 既有链路（pi-ai adapter 直连真上游）。
 * 本插件不做协议、不经手 key（§14.2 密文纪律的加强版：连「能经手」都没有）。
 *
 * 委托重试纪律：dsh-llm-retry 中间件按「注册时捕获的 providerRetryPolicy」决定
 * 重试——混合通道返回 maxRetries:0（外层不重试），执行链的重试由被委托的真
 * provider 自己的策略承担，避免外层×内层叠乘。
 *
 * 失败语义：llm.stream 会把 adapter 失败折叠成 finish error chunk（不抛）；仅
 * 中间件/迭代器自身抛错冒出。两者都计 errors 并对调用方透传，本层不做故障转移
 * （v1 交给 dsh 既有重试）。自定义码（MIX_*）构造走 P2-2 双路径工厂：0.2.2+
 * LlmError.fromFailure / 0.2.1 现构造器（特性探测，错误形状两路径一致）。
 */
import { MIX_AUTO_MODEL_ID, MIX_PROVIDER_ID } from './store.js'
import type { LlmAdapter, GenerateOptions, StreamChunk, ResolvedRetryPolicy, LlmProviderInfo, LlmModelInfo, LlmResolvedModelInfo, LlmError as LlmErrorShape } from '@deepseek-ai/dsh-llm'
import type { MixScheduler } from './scheduler.js'
import type { MixUpstream } from './types.js'

/** 运行时 dsh-llm 模块面（index.ts 动态 import 后传入——包缺席时混合通道 fail-open 禁用，不炸 bundle）。 */
export type DshLlmRuntime = typeof import('@deepseek-ai/dsh-llm');

/** dsh llm 服务消费面（只声明本文件用到的方法；ctx.get('llm') 探测后传入）。 */
export interface LlmRuntimeFace {
  registerAdapter(providers: readonly string[], adapter: LlmAdapter): { replace(next: readonly string[]): void };
  stream(options: Record<string, unknown>): AsyncIterable<unknown>;
}

export interface MixAdapterDeps {
  /** 混合上游活表（store 装载的 Map，面板热改即生效）。 */
  upstreams: () => Map<string, MixUpstream>;
  scheduler: MixScheduler;
  /** ctx.get('llm').stream（进程内委托入口）。 */
  llmStream: (options: Record<string, unknown>) => AsyncIterable<unknown>;
  stderr: (line: string) => void;
}

/** usage chunk 的宽松视图（字段缺失按 0 记；P3-19 补 cache 两字段——计费输入
 * 三字段口径 input+cacheRead+cacheWrite，漏计即少报）。 */
function usageOf(chunk: unknown): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null {
  if (chunk === null || typeof chunk !== 'object') return null
  const u = (chunk as Record<string, unknown>)['usage']
  if (u === null || typeof u !== 'object') return null
  const e = u as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0)
  const inputTokens = num(e['inputTokens'])
  const outputTokens = num(e['outputTokens'])
  const cacheReadTokens = num(e['cacheReadTokens'])
  const cacheWriteTokens = num(e['cacheWriteTokens'])
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return null
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

function isFinishError(chunk: unknown): boolean {
  if (chunk === null || typeof chunk !== 'object') return false
  const e = chunk as Record<string, unknown>
  if (e['type'] !== 'finish') return false
  const reason = e['reason']
  return reason !== null && typeof reason === 'object' && (reason as Record<string, unknown>)['kind'] === 'error'
}

/** 外层零重试策略（ResolvedNormalRetryPolicy 完整形状；maxRetries 0 = 值面零尝试）。 */
function zeroRetryPolicy(): ResolvedRetryPolicy {
  return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }
}

/** auto 模型在单上游上的落点（autoModel 优先，回退首个模型；无模型 = 不可执行）。
 *  P3-26：autoModel 失配（导入刷新后模型表不含它）回退首模型改为 **响亮**——
 *  stderr 告警一行，执行照常（不因陈旧决策炸 turn），但不再静默。
 *  P2-2：自定义码错误经 mixError 双路径工厂构造（见 createMixAdapter 内注）。 */
function autoModelOf(u: MixUpstream, mixError: (message: string, code: string) => LlmErrorShape, stderr: (line: string) => void): string {
  if (u.autoModel !== null && u.models.some((m) => m.id === u.autoModel)) return u.autoModel
  const first = u.models[0]
  if (first !== undefined) {
    if (u.autoModel !== null) {
      stderr(`mix autoModel "${u.autoModel}" 不在 "${u.provider}" 当前模型表内——回退首个模型 "${first.id}"（面板重新设置 autoModel 或重新导入）`)
    }
    return first.id
  }
  throw mixError(`混合上游 "${u.provider}" 没有可用模型（导入为空），无法执行智能调度请求`, 'MIX_NO_MODEL')
}

export function createMixAdapter(
  deps: MixAdapterDeps,
  rt: Pick<DshLlmRuntime, 'LlmAdapter' | 'LlmError'>,
): LlmAdapter {
  const { LlmAdapter, LlmError } = rt
  // ---- P2-2（dsh 0.2.2-alpha.2 升级指南 llm-error-builtin-codes）----
  // 0.2.2 起 `new LlmError` 的 code 收窄为内置码（BuiltinLlmFailureCode），自定义
  // 码（MIX_*）须走 `LlmError.fromFailure({ message, code, ...facts }, { cause })`
  // （failure 形状 = LlmFailure：message/code 必填 + status/providerRetryAfterMs/
  // requestId/offloadImages 可选事实；本层四码均无附加事实）。特性探测双路径：
  //   - fromFailure 在场（0.2.2+）→ 官方静态工厂构造；
  //   - 缺席（0.2.1 宿主）→ 现构造器。
  // 两路径产物的 code/message/failure/instanceof 完全一致（fromFailure 语义 =
  // 以同一 LlmFailure 事实构造同一 LlmError 类）。ABORTED 等内置码两版本都收，
  // 继续走构造器不经本工厂。最小局部类型断言读取静态面，不引 any。
  // 回退支按 0.2.1 构造器签名（code: string）局部定型——devDep 钉 0.2.2-rc.5
  // 后官方类型已收窄为 BuiltinLlmFailureCode，直传自定义码编译不过；运行时该支
  // 只在 fromFailure 缺席的 0.2.1 宿主上走，彼处构造器本就收 string。
  const llmErrorStatic = LlmError as unknown as {
    fromFailure?: (failure: { readonly message: string; readonly code: string }, options?: { cause?: unknown }) => LlmErrorShape;
  };
  const LegacyLlmError = LlmError as unknown as new (message: string, code: string) => LlmErrorShape;
  const mixError = (message: string, code: string): LlmErrorShape =>
    typeof llmErrorStatic.fromFailure === 'function'
      ? llmErrorStatic.fromFailure({ message, code })
      : new LegacyLlmError(message, code);
  class MixAdapter extends LlmAdapter {
    /** 选择器分组显示名（providerInfo 是 llm 注册表取名的唯一口）。 */
    override providerInfo(_provider: string): LlmProviderInfo {
      return { id: MIX_PROVIDER_ID, name: 'AgentOS 混合通道' }
    }

    /** 外层零重试（重试职责全交被委托的真 provider，见文件头）。 */
    override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
      return zeroRetryPolicy()
    }

    /** 动态模型目录：auto + 各启用上游的全部模型（面板启停即时反映）。 */
    override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
      void provider
      const ups = [...deps.upstreams().values()].filter((u) => u.enabled)
      const out: LlmModelInfo[] = []
      out.push({
        provider: MIX_PROVIDER_ID,
        id: MIX_AUTO_MODEL_ID,
        name: '智能调度（混合通道）',
        description: ups.length === 0
          ? '暂无启用的混合上游（在 AgentOS 面板「上游」页导入/启用）'
          : `在 ${ups.length} 个启用上游间自动调度（并发受每上游上限约束）`,
      })
      for (const u of ups) {
        for (const m of u.models) {
          out.push({
            provider: MIX_PROVIDER_ID,
            id: `${u.provider}/${m.id}`,
            name: `${m.name} · ${u.displayName}`,
            description: `固定经 ${u.displayName}（选择后本会话绑定该上游）`,
          })
        }
      }
      return out
    }

    /** 模型元数据（contextWindow 有则带进 context 段；未知形状回退基类缺省）。 */
    override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      const base: LlmResolvedModelInfo = { provider, id: model, name: model }
      if (model === MIX_AUTO_MODEL_ID) return base
      for (const u of deps.upstreams().values()) {
        if (!model.startsWith(u.provider + '/')) continue
        const real = model.slice(u.provider.length + 1)
        const m = u.models.find((x) => x.id === real)
        return {
          provider,
          id: model,
          name: m !== undefined ? `${m.name} · ${u.displayName}` : model,
          ...(m?.contextWindow !== undefined ? { context: { contextWindow: m.contextWindow } } : {}),
        }
      }
      return base
    }

    /** 唯一必需方法（基类 abstract）：解析目标 → 并发名额 → 进程内委托透传。 */
    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      const model = options.model
      const sessionId = options.sessionId
      const signal = options.signal
      const aborted = (): boolean => signal !== undefined && signal.aborted
      const ups = deps.upstreams()

      // ---- 目标解析：显式 `<route>/<model>` 绑定；auto = 绑定优先，无绑定选源 ----
      let target: { provider: string; model: string } | null = null
      if (model !== '' && model !== MIX_AUTO_MODEL_ID) {
        for (const u of ups.values()) {
          if (!model.startsWith(u.provider + '/')) continue
          if (!u.enabled) {
            throw mixError(`混合上游 "${u.provider}" 已在 AgentOS 面板禁用`, 'MIX_TARGET_DISABLED')
          }
          target = { provider: u.provider, model: model.slice(u.provider.length + 1) }
          if (sessionId !== undefined) deps.scheduler.bind(sessionId, u.provider)
          break
        }
        if (target === null) {
          // 显式 `<route>/<model>` 未中任何上游 = 用户钉死的模型已移除/改名——
          // 响亮报错而非静默滑入 auto 换靶执行（总校验 P3：换上游花钱且无感知）。
          // 「绑定失效回退 auto」只覆盖 auto 路径的会话绑定（resolveBinding 返
          // null），不覆盖显式选择。
          throw mixError(`混合通道目录中没有模型 "${model}"（上游可能已移除/改名/禁用）——请在模型选择器重新选择`, 'MIX_NO_MODEL')
        }
      }
      if (target === null) {
        const enabled = [...ups.values()].filter((u) => u.enabled)
        if (enabled.length === 0) {
          throw mixError('混合通道没有启用的上游（在 AgentOS 面板「上游」页导入/启用）', 'MIX_NO_UPSTREAM')
        }
        const enabledSet = new Set(enabled.map((u) => u.provider))
        const bound = deps.scheduler.resolveBinding(sessionId, enabledSet)
        let chosen: MixUpstream | undefined
        if (bound !== null) {
          chosen = enabled.find((x) => x.provider === bound)
          deps.stderr(`mix auto -> bound upstream ${bound} (session ${sessionId ?? 'n/a'})`)
        } else {
          const picked = deps.scheduler.pickAuto(enabled.map((x) => x.provider))
          chosen = picked !== null ? enabled.find((x) => x.provider === picked) : undefined
        }
        if (chosen === undefined) {
          throw mixError('混合通道选源失败（无可用上游）', 'MIX_NO_UPSTREAM')
        }
        target = { provider: chosen.provider, model: autoModelOf(chosen, mixError, deps.stderr) }
      }
      if (target.provider === MIX_PROVIDER_ID) {
        // 自引用防护：混合上游目录永不收录 agentos-mix 自身（导入侧已滤）。
        throw mixError('混合通道不能委托自身（自引用防护）', 'MIX_SELF_REFERENCE')
      }

      // ---- 名额 + 统计（isAborted 用函数读：绕开 TS 对同一引用的恒值窄化）----
      if (aborted()) {
        throw new LlmError('分发前已中止', 'ABORTED')
      }
      try {
        await deps.scheduler.acquire(target.provider)
      } catch (e: unknown) {
        // P3-16：等位 flush（dropProvider）拒绝此前用普通 Error——llm 归一化按
        // code 映射，普通 Error 落 UNKNOWN。此处翻成契约码 MIX_NO_UPSTREAM 上抛
        // （调度器保持 dsh-llm 零依赖，翻译在本层做）。
        throw mixError((e as Error)?.message ?? '混合上游已移除，排队中的请求中止', 'MIX_NO_UPSTREAM')
      }
      if (aborted()) {
        deps.scheduler.release(target.provider)
        throw new LlmError('排队中已中止', 'ABORTED')
      }
      deps.scheduler.markStart(target.provider)
      let ok = true
      let inputTokens = 0
      let outputTokens = 0
      let cacheReadTokens = 0
      let cacheWriteTokens = 0
      try {
        const delegated: Record<string, unknown> = { ...options, provider: target.provider, model: target.model }
        for await (const raw of deps.llmStream(delegated)) {
          const chunk = raw as StreamChunk
          const usage = usageOf(chunk)
          if (usage !== null) {
            inputTokens += usage.inputTokens
            outputTokens += usage.outputTokens
            cacheReadTokens += usage.cacheReadTokens
            cacheWriteTokens += usage.cacheWriteTokens
          }
          if (isFinishError(chunk)) ok = false
          yield chunk
        }
      } catch (e: unknown) {
        ok = false
        throw e
      } finally {
        // P3-19：用户中止（signal 已 abort——生成器被 .return() 正常收尾或迭代
        // 中抛 AbortError 两形态都落这里）独立计 aborted，不再静默计入 ok。
        const wasAborted = aborted()
        deps.scheduler.markDone(target.provider, ok && !wasAborted, wasAborted, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
        deps.scheduler.release(target.provider)
      }
    }
  }
  return new MixAdapter()
}
