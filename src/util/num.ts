/**
 * num.ts — 数值归一小工具族（跨模块共用；各变体语义有别，逐个注明，勿混用）。
 *
 * 收编自 gateway/core.ts（intOr）、kernel/aimd.ts 与 gateway/cache-telemetry.ts
 * （posInt/clamp）、gateway/capacity-probe.ts（clampInt/positiveOr/nonNegativeOr）、
 * console/host.ts（positiveIntOr）。零依赖。
 */

/** unknown → 整数兜底：非法回退 fallback；合法但 < min 时回退 max(fallback, min)（不向上钳制）。 */
export function intOr(v: unknown, fallback: number, min = 1): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback
  return n < min ? Math.max(fallback, min) : n
}

/** number|undefined → 正整数兜底：非法回退 fallback；合法取整后钳到 ≥ min。 */
export function posInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.floor(value))
}

/** 普通钳制（不取整）。 */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

/** number|undefined → 区间整数兜底：非法回退 fallback；合法取整后钳到 [min, max]。 */
export function clampInt(v: number | undefined, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback
  return Math.min(max, Math.max(min, n))
}

/** 严格正数兜底（不取整，保留小数——capacity-probe 语义）。 */
export function positiveOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  return fallback
}

/** 严格正整数兜底（取整——console/host 语义；与 positiveOr 的差别就在 floor）。 */
export function positiveIntOr(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fallback
  return Math.floor(v)
}

/** 非负数兜底（不取整）。 */
export function nonNegativeOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  return fallback
}
