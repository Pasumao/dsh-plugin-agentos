/**
 * http.ts — HTTP 侧共用小工具。零依赖（node: 内置）。
 */
import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * AG-12 恒时字符串比较（sha256 定长摘要 + timingSafeEqual）：`===` 逐字节短路
 * 理论上可被计时侧信道逐位猜 token——回环+UUID 下实际可利用性低，零成本加固。
 * timingSafeEqual 对长度不等输入会 throw：先各自哈希成 32 字节摘要再比，
 * 不泄漏原长度、对任意输入形状安全。
 */
export function eqConstantTime(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(a).digest(),
    createHash('sha256').update(b).digest(),
  )
}
