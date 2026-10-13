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
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    total: number | null;
}
export type UsageVendor = 'deepseek-flat' | 'openai-details' | 'openai-plain' | 'anthropic' | 'unknown';
export interface UsageMatch {
    usage: CanonicalUsage;
    vendor: UsageVendor;
}
/**
 * 识别并归一上游 usage 对象（telemetry-notes §1.2 映射表，优先级从高到低）：
 * 1. DeepSeek 扁平（prompt_cache_hit_tokens / prompt_cache_miss_tokens 在场）
 * 2. Anthropic（cache_read_input_tokens / cache_creation_input_tokens 在场）
 * 3. OpenAI/智谱嵌套（prompt_tokens_details.cached_tokens 在场）
 * 4. 无缓存字段（有 prompt_tokens/completion_tokens → openai-plain，cacheRead=null 未知）
 * 5. 不可识别 → 返回 null（调用方计 usage_absent，可告警不崩溃，§5.11-3）
 *
 * 实现细则（§1.2 要点，全部有 M1/M2 实测背书）：
 *  - DeepSeek 响应可能同时携带扁平 + 嵌套（prompt_tokens_details.cached_tokens），
 *    **扁平优先**——第 1 档命中即返回，不再看嵌套；
 *  - DeepSeek `prompt_tokens = hit + miss`（M2 实测 949 = 768 + 181）→ input 取
 *    miss（全价口径）；miss 缺席时退化 prompt − hit；两者都推不出 → input=null；
 *  - 智谱 `reasoning_tokens` 已计入 completion_tokens（M1：completion 16 / reasoning
 *    16 / total 41 = 25+16）→ output 原样取 completion_tokens，**不再加 reasoning**；
 *  - OpenAI 语义 prompt **含** cached → input = prompt − cached；prompt 缺席时
 *    input=null（只有 cacheRead 可信）；
 *  - openai-plain 的 cacheRead=null 表示「未知非 0」——保守按全价 input 记账；
 *  - total：上游自报 total_tokens 原样；缺失时按 §1.1 兜底 input+cacheRead+output
 *    （三家全缺才 null；对 openai-plain 即 prompt+completion，与自报口径一致）；
 *  - 字段「在场」判定：值为有限非负数才算（token 计数语义；字符串/负数/NaN 一律
 *    视为缺席，防脏数据污染记账）。
 */
export declare function matchUsage(raw: unknown): UsageMatch | null;
/**
 * 流式累积快照合并：逐字段取 MAX 不取 SUM（§17：SUM 会把 prompt 算两遍——
 * HiveMind 真实 bug）。任一侧为 null 返回另一侧；两侧皆 null 返回 null。
 * 返回值为新对象（不与入参共享引用，调用方可安全改写）。
 */
export declare function mergeUsage(a: CanonicalUsage | null, b: CanonicalUsage | null): CanonicalUsage | null;
