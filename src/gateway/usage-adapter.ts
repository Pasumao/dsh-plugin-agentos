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
export function matchUsage(raw: unknown): UsageMatch | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  // 1. DeepSeek 扁平（命中/缺席任一字段在场即认；扁平优先于嵌套，§1.2）
  const hit = num(obj.prompt_cache_hit_tokens);
  const miss = num(obj.prompt_cache_miss_tokens);
  if (hit !== null || miss !== null) {
    const prompt = num(obj.prompt_tokens);
    let input: number | null;
    if (miss !== null) {
      input = miss;
    } else if (prompt !== null && hit !== null) {
      input = Math.max(0, prompt - hit); // 数据不一致（hit > prompt）时封 0，防负数入账
    } else {
      input = null;
    }
    const output = num(obj.completion_tokens);
    const usage: CanonicalUsage = {
      input,
      output,
      cacheRead: hit,
      cacheWrite: null, // 两家 chat completions 均无缓存写入形态（§1.1）
      total: num(obj.total_tokens) ?? sumFallback(input, hit, output),
    };
    return { usage, vendor: 'deepseek-flat' };
  }

  // 2. Anthropic（read/creation 任一字段在场即认；input 天然不含缓存，原样）
  const cacheRead = num(obj.cache_read_input_tokens);
  const cacheWrite = num(obj.cache_creation_input_tokens);
  if (cacheRead !== null || cacheWrite !== null) {
    const input = num(obj.input_tokens);
    const output = num(obj.output_tokens);
    const usage: CanonicalUsage = {
      input,
      output,
      cacheRead,
      cacheWrite,
      total: num(obj.total_tokens) ?? sumFallback(input, cacheRead, output),
    };
    return { usage, vendor: 'anthropic' };
  }

  // 3. OpenAI/智谱嵌套（prompt_tokens_details.cached_tokens 在场；prompt 含 cached）
  const details = obj.prompt_tokens_details;
  const cached =
    typeof details === 'object' && details !== null
      ? num((details as Record<string, unknown>).cached_tokens)
      : null;
  if (cached !== null) {
    const prompt = num(obj.prompt_tokens);
    const input = prompt !== null ? Math.max(0, prompt - cached) : null;
    const output = num(obj.completion_tokens);
    const usage: CanonicalUsage = {
      input,
      output,
      cacheRead: cached,
      cacheWrite: null,
      total: num(obj.total_tokens) ?? sumFallback(input, cached, output),
    };
    return { usage, vendor: 'openai-details' };
  }

  // 4. openai-plain（有 prompt/completion 任一即认；cacheRead=null = 未知非 0）
  const prompt = num(obj.prompt_tokens);
  const completion = num(obj.completion_tokens);
  if (prompt !== null || completion !== null) {
    const usage: CanonicalUsage = {
      input: prompt, // 保守按全价记账（§1.2「无缓存字段」行）
      output: completion,
      cacheRead: null,
      cacheWrite: null,
      total: num(obj.total_tokens) ?? sumFallback(prompt, null, completion),
    };
    return { usage, vendor: 'openai-plain' };
  }

  // 5. 不可识别（空对象 / 全脏字段 / 非对象）→ null，调用方计 usage_absent
  return null;
}

/**
 * 流式累积快照合并：逐字段取 MAX 不取 SUM（§17：SUM 会把 prompt 算两遍——
 * HiveMind 真实 bug）。任一侧为 null 返回另一侧；两侧皆 null 返回 null。
 * 返回值为新对象（不与入参共享引用，调用方可安全改写）。
 */
export function mergeUsage(a: CanonicalUsage | null, b: CanonicalUsage | null): CanonicalUsage | null {
  if (a === null && b === null) return null;
  if (a === null || b === null) {
    const s = (a ?? b) as CanonicalUsage; // 首行守卫保证两侧皆 null 已返回
    return { input: s.input, output: s.output, cacheRead: s.cacheRead, cacheWrite: s.cacheWrite, total: s.total };
  }
  const max = (x: number | null, y: number | null): number | null => {
    if (x === null) return y;
    if (y === null) return x;
    return Math.max(x, y);
  };
  return {
    input: max(a.input, b.input),
    output: max(a.output, b.output),
    cacheRead: max(a.cacheRead, b.cacheRead),
    cacheWrite: max(a.cacheWrite, b.cacheWrite),
    total: max(a.total, b.total),
  };
}

// ---------- 小工具（非导出） ----------

/** 数值字段提取：仅有限非负数有效（token 计数语义）；其余一律视为缺席。 */
function num(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return v;
}

/** §1.1 total 兜底：input+cacheRead+output；三者全缺才 null。 */
function sumFallback(input: number | null, cacheRead: number | null, output: number | null): number | null {
  if (input === null && cacheRead === null && output === null) return null;
  return (input ?? 0) + (cacheRead ?? 0) + (output ?? 0);
}
