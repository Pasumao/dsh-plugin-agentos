/**
 * pool-persist.ts — 多池持久化路径解析（纯函数，零 IO）。
 *
 * 设计书出处：§14 `pools.<id>.persistPath`——「绑定表持久化文件名（相对 logDir；
 * 缺省首池 pool.json、多池缺省 pool.<id>.json 防互踩）；null = 不持久化」。
 *
 * 本模块把该条款收成一个可独立机检的纯函数（网关 §5.8 接线处的 443-453 行现状只给
 * 首池建持久化；本函数给出全池表的一次性解析，供架构师接线 perPool 形态消费）：
 * - 显式 string 优先（相对 logDir 的文件名，join 拼接）；
 * - 显式 null = 该池不持久化（path 为 null，调用方不得为其建持久化）；
 * - 缺省：单池 'pool.json'（注记定版文件名）、多池 'pool.<id>.json'（防互踩——
 *   多个池绝不能共享一个文件，否则 last-writer-wins 互踩绑定表）；
 * - logDir 为 undefined → 全部 null（无落盘目录 = 整体不持久化，含显式 string 项——
 *   没有目录就没有「相对」可言，宁可少持久化不可写错位置）。
 *
 * 零依赖：仅 node:path join（node: 内置）。
 */
import { join } from 'node:path';

/** 池持久化声明（§14 pools.<id> 的 persistPath 视角；persistPath 键可缺省）。 */
export interface PoolPersistEntry {
  /** 池别名（verbatim 透传；大小写归一由消费方 PoolManager 负责）。 */
  poolId: string;
  /** §14 pools.<id>.persistPath：相对 logDir 文件名；null = 不持久化；缺省按池数推导。 */
  persistPath?: string | null;
}

/** 单池解析产出：path 为 null = 该池不持久化（显式 null 或 logDir 缺失）。 */
export interface PoolPersistPath {
  readonly poolId: string;
  /** 绝对路径（join(logDir, name)；logDir 本身须为绝对——本函数不 resolve）。 */
  readonly path: string | null;
}

/**
 * 解析全部池的持久化路径（§14 pools.<id>.persistPath）：
 * - 显式 string 优先：join(logDir, persistPath)——§14 明写「文件名（相对 logDir）」，
 *   传绝对路径不做特判（与网关现状 join 语义逐字节一致）；
 * - 显式 null → 该池 null（不持久化）；
 * - 缺省（undefined 或空串）→ 单池 'pool.json'、多池 'pool.<id>.json'（id 用条目
 *   poolId 原文，与网关现行 `pool.${id}.json` 命名一致）；
 * - logDir undefined → 全部 null（不持久化，显式 string 也不例外）。
 *
 * 纯函数：不建目录、不触碰文件、不改入参；条目逐条独立解析（不跨条目去重）。
 */
export function resolvePoolPersistPaths(
  entries: readonly PoolPersistEntry[],
  logDir: string | undefined,
): Array<PoolPersistPath> {
  if (logDir === undefined) {
    return entries.map((e) => ({ poolId: e.poolId, path: null }));
  }
  const multi = entries.length > 1;
  return entries.map((e) => {
    const explicit = e.persistPath;
    if (typeof explicit === 'string' && explicit !== '') {
      return { poolId: e.poolId, path: join(logDir, explicit) };
    }
    if (explicit === null) {
      return { poolId: e.poolId, path: null };
    }
    // 缺省（undefined / 空串视同未给）：单池注记定版名，多池加 id 防互踩
    return { poolId: e.poolId, path: join(logDir, multi ? `pool.${e.poolId}.json` : 'pool.json') };
  });
}
