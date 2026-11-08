/**
 * upstream-policy.ts — per-upstream retry/RPM 覆盖解析器（纯函数，零 IO）。
 *
 * 设计书出处：
 * - §14.1 `upstreams[].retry`：upstream 级 `{ maxRetries, retryableCodes }` 覆盖全局
 *   `retry` 的同名键——「§5.13 per-upstream 码集/maxRetries 落地口」；
 * - §5.13：Gate1 提交前透明重试「per-upstream 可配可重试码集与 maxRetries（默认 2）」；
 * - §5.12 端到端总尝试不变量：upstream 总尝试 ≤ maxTotalAttempts（全表默认 6，
 *   (maxRetries 2+1) × (dshMaxRetries 1+1)）。本模块做其 per-upstream 版机检：
 *   **解析出的 maxRetries 必须落在 [0, maxTotalAttempts-1]**（maxRetries+1 ≤
 *   maxTotalAttempts——dsh 侧乘数 ≥ 1，故网关侧单乘数不得独占全部预算），越界抛错拒配。
 * - §14 `rpm` / `rpmBurst`：per-upstream 覆盖，`null` 是显式语义（rpm null = 桶停用、
 *   rpmBurst null = 派生默认），与「键缺失 = 回退全局」是两回事——三态透传。
 *
 * 职责边界：本模块只做「覆盖 vs 全局」的合并与域校验；数值合法性（如 rpm > 0、
 * retryableCodes ⊆ 400..599 的全局侧）由 §14 归一化层（normalizeConfig）负责——
 * 全局策略在本模块视为受信输入。
 *
 * 复用纪律：默认码集只从 `./retry.js` 只读 import `DEFAULT_RETRYABLE_CODES`
 * （§5.13 默认 500/502/503/504），不复制常量、不改 retry.ts。零依赖。
 */
import { DEFAULT_RETRYABLE_CODES } from '../kernel/retry.js';

// ---------- retry 覆盖（§14.1 upstreams[].retry / §5.13） ----------

/** per-upstream retry 覆盖（§14.1 upstreams[].retry；normalize 后形状，键均可缺省）。 */
export interface UpstreamRetryOverride {
  /** 覆盖网关重试上限（Gate1 重试次数，§5.13；缺省回退全局 retry.maxRetries）。 */
  maxRetries?: number;
  /**
   * 覆盖可重试码集（HTTP 400..599 整数数组；**空数组 = 全部状态码不可重试，合法**
   * ——等价于关掉该 upstream 的 Gate1 码重试通道，网络错误仍按 §5.13 语义处理）；
   * 缺省回退全局码集。429 不属本通道（§5.13：429 走吸收/透传，码集含 429 无效）。
   */
  retryableCodes?: number[];
}

/** 全局 retry 策略（受信输入；来自 §14 retry 归一化结果）。 */
export interface GlobalRetryPolicy {
  /** 全局网关重试上限（默认 2）。 */
  maxRetries: number;
  /** 全局可重试码集（默认 DEFAULT_RETRYABLE_CODES）。 */
  retryableCodes: readonly number[];
  /** §5.12 总尝试不变量的网关侧预算上限（全表默认 6；maxRetries+1 不得越过它）。 */
  maxTotalAttempts: number;
}

/** 解析产出：可直接喂 gate1DecideEx 的 per-upstream 生效策略。 */
export interface ResolvedRetryPolicy {
  maxRetries: number;
  /** 新数组（副本）；调用方改动不回写全局/默认码集。 */
  retryableCodes: number[];
}

/**
 * 合并 per-upstream retry 覆盖（§14.1 upstreams[].retry 落地口）：
 * - 覆盖键缺省（undefined）逐键回退全局；ov 整体 undefined = 无覆盖，全回退；
 * - maxRetries 域 **[0, maxTotalAttempts-1]**（§5.12 总尝试不变量的 per-upstream
 *   版机检，含对全局回退值的校验——两处来源同责）；非整数/负数/越界一律 throw，
 *   错误信息含 `§5.12`（selfcheck 机检口径一致）；
 * - retryableCodes 覆盖值必须是 400..599 整数数组（空数组合法 = 全部不可重试），
 *   非数组 / 含小数 / 含超界值 throw（错误信息含 `§5.13`）；全局码集视为受信输入，
 *   仅在运行时缺失（JS 调用方）时回退 DEFAULT_RETRYABLE_CODES。
 *
 * 纯函数：不改任何入参；返回的码集是新数组。
 */
export function resolveRetryPolicy(
  ov: UpstreamRetryOverride | undefined,
  global: GlobalRetryPolicy,
): ResolvedRetryPolicy {
  const maxRetries = ov?.maxRetries !== undefined ? ov.maxRetries : global.maxRetries;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > global.maxTotalAttempts - 1) {
    throw new Error(
      `agentos: retry maxRetries=${String(maxRetries)} out of domain [0, ${String(global.maxTotalAttempts - 1)}]` +
        ` (per-upstream check of total-attempts invariant (maxRetries+1) <= maxTotalAttempts, §5.12)`,
    );
  }
  const hasCodesOverride = ov?.retryableCodes !== undefined;
  if (hasCodesOverride) validateRetryableCodes(ov.retryableCodes);
  // 运行时防御：TS 契约要求 global.retryableCodes 必给，JS 调用方缺失时回退 §5.13 默认码集。
  const baseCodes = global.retryableCodes ?? DEFAULT_RETRYABLE_CODES;
  return {
    maxRetries,
    // 副本出参：DEFAULT_RETRYABLE_CODES 是 frozen 只读数组，返回 number[] 类型须解冻拷贝。
    retryableCodes: hasCodesOverride ? [...(ov.retryableCodes as number[])] : [...baseCodes],
  };
}

/** 码集域校验（§5.13 per-upstream 码集）：400..599 整数数组，空数组合法。 */
function validateRetryableCodes(codes: unknown): void {
  if (!Array.isArray(codes)) {
    throw new Error(
      `agentos: per-upstream retryableCodes must be an array of HTTP status integers in [400,599] (§5.13)`,
    );
  }
  for (const c of codes) {
    if (!Number.isInteger(c) || c < 400 || c > 599) {
      throw new Error(
        `agentos: per-upstream retryableCodes entry ${String(c)} is not an HTTP 4xx/5xx integer in [400,599] (§5.13; empty array = nothing retryable, allowed)`,
      );
    }
  }
}

// ---------- RPM 覆盖（§14 upstreams[].rpm / rpmBurst） ----------

/** per-upstream RPM 覆盖（§14；两键均可缺省）。 */
export interface UpstreamRpmOverride {
  /** 覆盖每分钟请求数上限；null = 该 upstream 令牌桶停用（显式语义，非回退）。 */
  rpm?: number | null;
  /** 覆盖桶容量 burst；null = 派生默认（§14 派生 = gateway.concurrency，显式语义非回退）。 */
  rpmBurst?: number | null;
}

/**
 * 合并 per-upstream RPM 覆盖（§14）：逐键三态——
 * - undefined（键缺失）= 回退全局；
 * - null = 显式停用/派生，语义透传（不得回退全局）；
 * - 数字 = 覆盖值。
 * ov 整体 undefined → 两键全等于全局值。数值域校验（>0、有限）归 normalizeConfig，
 * 本函数只做合并透传。纯函数：不改入参，恒返回新对象。
 */
export function resolveRpmPolicy(
  ov: UpstreamRpmOverride | undefined,
  global: { rpm: number | null; rpmBurst: number | null },
): { rpm: number | null; rpmBurst: number | null } {
  return {
    rpm: ov?.rpm !== undefined ? ov.rpm : global.rpm,
    rpmBurst: ov?.rpmBurst !== undefined ? ov.rpmBurst : global.rpmBurst,
  };
}
