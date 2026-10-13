/**
 * gateway/usage-adapter.ts — B4 usage 字段适配层（契约：docs/telemetry-notes.md §1）
 *
 * 职责：把两家（DeepSeek/智谱 GLM）+ Anthropic 形态的 usage 原始对象归一为
 * canonical 形状（账单语义分列），供 C10 缓存遥测 / P8 预算 / P8 对账消费。
 * 识别优先级与字段映射表见 telemetry-notes §1.2（夹具 = M1/M2 实测原样）。
 *
 * 本文件当前的类型面为架构师定版契约；matchUsage/mergeUsage 实现体随 P2b
 * 遥测批次重建（v0.6.0）。单一事实来源：budget/reconcile 以 `import type` 消费
 * CanonicalUsage（编译期 only，零运行时依赖）。
 */

/** canonical usage（账单口径分列，§1.1）。字段语义：
 *  - input：全价输入 tokens（未命中缓存部分；账单「重算输入」口径）
 *  - output：补全 tokens（含 reasoning——实测 reasoning 已计入 completion_tokens）
 *  - cacheRead：缓存命中输入 tokens；无缓存字段 = null（未知，非 0）
 *  - cacheWrite：缓存写入（Anthropic 形态独有）
 *  - total：上游自报总数（对账用；缺失时 input+cacheRead+output 兜底）
 */
export interface CanonicalUsage {
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  total: number | null
}

export type UsageVendor = 'deepseek-flat' | 'openai-details' | 'openai-plain' | 'anthropic' | 'unknown'

export interface UsageMatch {
  usage: CanonicalUsage
  vendor: UsageVendor
}

/**
 * 识别并归一上游 usage 对象（telemetry-notes §1.2 映射表，优先级从高到低）：
 * 1. DeepSeek 扁平（prompt_cache_hit_tokens / prompt_cache_miss_tokens 在场）
 * 2. Anthropic（cache_read_input_tokens / cache_creation_input_tokens 在场）
 * 3. OpenAI/智谱嵌套（prompt_tokens_details.cached_tokens 在场）
 * 4. 无缓存字段（有 prompt_tokens/completion_tokens → openai-plain，cacheRead=null 未知）
 * 5. 不可识别 → 返回 null（调用方计 usage_absent，可告警不崩溃，§5.11-3）
 */
export function matchUsage(raw: unknown): UsageMatch | null {
  void raw
  return null // TODO(p2b): 随 v0.6.0 遥测批次实现（现仅类型契约定版）
}

/**
 * 流式累积快照合并：逐字段取 MAX 不取 SUM（§17：SUM 会把 prompt 算两遍——
 * HiveMind 真实 bug）。任一侧为 null 返回另一侧；两侧皆 null 返回 null。
 */
export function mergeUsage(a: CanonicalUsage | null, b: CanonicalUsage | null): CanonicalUsage | null {
  void a
  void b
  return null // TODO(p2b): 随 v0.6.0 遥测批次实现
}
