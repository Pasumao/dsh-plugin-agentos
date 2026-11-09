/**
 * obj.ts — 跨域共用对象判定（v0.21.1 收编下沉：原 gateway/config.ts 导出版，
 * gateway/index.ts 与 taskmgr/normalize.ts 曾各复写一份逐字相同的本地副本——
 * 三胞胎收编于此；config.ts 保留同名再导出，既有 `from './config.js'` 导入面
 * 不变）。零依赖。
 */

/** unknown → 可索引记录形状判定（逐键取值的前置闸；数组不算对象）。 */
export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
