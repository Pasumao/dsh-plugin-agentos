/**
 * err.ts — 任意抛出物 → 短错误文本。
 *
 * 与既有内联形态 `String((e as Error)?.message ?? e)` 逐语义等价：message 为
 * null/undefined 时回退 String(e)，其余取 String(message)。注意与
 * upstream/pool.ts 的 instanceof Error 变体语义不同（非 Error 但带 .message 的
 * 对象：本函数取 message、instanceof 变体取 String(e)），pool 侧保持原样不收编。
 * 零依赖。
 */
export function errText(e: unknown): string {
  const m = (e as { message?: unknown } | null | undefined)?.message
  return m === undefined || m === null ? String(e) : String(m)
}
