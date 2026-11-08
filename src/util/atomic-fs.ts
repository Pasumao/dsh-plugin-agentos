/**
 * atomic-fs.ts — 同步原子写共用件（temp+rename：读者只见整旧或整新，Windows 安全）。
 *
 * Io 注入面供测试 fake；缺省 node:fs。目录确保（mkdirSync）与失败记账（计数/
 * 告警语义各模块不同）留在调用方。零依赖（node: 内置）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

/** 五方法同步 fs 结构化子集（budget/ledger 等持久化模块共用注入面）。 */
export interface FsIo {
  existsSync(path: string): boolean
  readFileSync(path: string, encoding: 'utf8'): string
  writeFileSync(path: string, data: string): void
  renameSync(oldPath: string, newPath: string): void
  mkdirSync(path: string, opts: { recursive: true }): void
}

/** 缺省绑定：node:fs 同步 API。 */
export const nodeFsIo: FsIo = {
  existsSync: (p) => existsSync(p),
  readFileSync: (p, enc) => readFileSync(p, enc),
  writeFileSync: (p, data) => writeFileSync(p, data),
  renameSync: (o, n) => renameSync(o, n),
  mkdirSync: (p, opts) => mkdirSync(p, opts),
}

/** temp+rename 原子写（调用方自行负责目录确保与 try/catch 记账）。 */
export function atomicWriteSync(io: Pick<FsIo, 'writeFileSync' | 'renameSync'>, path: string, data: string): void {
  const tmp = path + '.tmp'
  io.writeFileSync(tmp, data)
  io.renameSync(tmp, path)
}
