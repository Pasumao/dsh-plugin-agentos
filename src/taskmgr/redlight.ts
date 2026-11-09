/**
 * taskmgr/redlight.ts — §29.4-18 限流红灯板（SIGXCPU 会话级背压可见性，P5 内核）。
 *
 * 条款 ↔ 契约对照（DESIGN §29.4-18 / §10.2「限流可见性」）：
 *   判据         admission backpressure / queue-timeout 且 sess: 身份 → 置红；
 *                **判据由壳层控制**（壳层从网关 admission 事件侧调用 mark），
 *                本层只做存取（不校验 key 形状、不感知网关）。
 *   TTL          置红 10min 自动过期；恢复自然到期，不主动撤红（面板自解释——
 *                §29.4-18 原文）。**零 setInterval**：过期靠读路径（list）顺手扫
 *                惰性清理，与 governance/modules.ts「无后台定时器纪律」同款。
 *   去重         同一行键只保一条红灯：同 key 重复 mark 刷新 until（t 保持首置
 *                时刻、detail 有新值则覆盖），不产生重复条目；换 reason 视为
 *                同一盏灯换语义（覆盖 reason + 刷新 until）——与 wire 的
 *                redsClear: string[]（行键粒度）对齐，客户端按行键撤灯无歧义。
 *   时钟         now 注入（单测确定性）；mark 可显式传 t（事件回放口径）。
 *
 * wire 契约见 types.ts（本文件是 §29.4-18 落点，消费 RedEntry 形状）。
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */
import type { RedEntry } from './types.js';

/** 红灯板选项（注入时钟 / TTL——单测确定性）。 */
export interface RedLightOptions {
  /** 注入时钟（缺省 Date.now）。 */
  now?: () => number;
  /** TTL 毫秒（缺省 600_000 = §29.4-18「10min TTL」）。 */
  ttlMs?: number;
}

/** §29.4-18 缺省 TTL：10 分钟。 */
export const RED_TTL_MS = 600_000;

/**
 * RedLightBoard — 限流红灯板（行键 → 单条 RedEntry，10min TTL 惰性过期）。
 * 存取面：mark（置红/刷新）/ clear（撤红）/ list（未过期视图，顺手清理）。
 */
export class RedLightBoard {
  #now: () => number;
  #ttlMs: number;
  /** 行键 → 红灯条目（同一行键只保一条，见头注去重语义）。 */
  #entries = new Map<string, RedEntry>();

  constructor(options?: RedLightOptions) {
    this.#now = options?.now ?? Date.now;
    const ttl = options?.ttlMs;
    this.#ttlMs = typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0 ? ttl : RED_TTL_MS;
  }

  /**
   * 置红（已有条目则刷新 until；detail 有新值则覆盖；reason 换挡则覆盖）。
   * t 缺省用注入时钟；返回归一后的条目快照。
   */
  mark(key: string, reason: RedEntry['reason'], detail?: string, t?: number): RedEntry {
    const at = typeof t === 'number' ? t : this.#now();
    const existing = this.#entries.get(key);
    if (existing) {
      existing.reason = reason;
      existing.until = at + this.#ttlMs;
      if (typeof detail === 'string') existing.detail = detail;
      return { ...existing };
    }
    const entry: RedEntry = { key, reason, t: at, until: at + this.#ttlMs };
    if (typeof detail === 'string') entry.detail = detail;
    this.#entries.set(key, entry);
    return { ...entry };
  }

  /** 撤红（行键粒度；返回是否确有条目被移除）。 */
  clear(key: string): boolean {
    return this.#entries.delete(key);
  }

  /** 未过期红灯视图（升序按置红时刻；读路径顺手清理过期项——零定时器）。 */
  list(t?: number): RedEntry[] {
    const now = typeof t === 'number' ? t : this.#now();
    const live: RedEntry[] = [];
    for (const [key, entry] of this.#entries) {
      if (entry.until > now) {
        live.push({ ...entry });
      } else {
        this.#entries.delete(key); // 惰性过期：读到即扫，绝无 setInterval
      }
    }
    return live.sort((a, b) => a.t - b.t || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /** 当前（含未过期判定前的）条目数——观测面，供壳层 status 视图。 */
  size(): number {
    return this.#entries.size;
  }
}
