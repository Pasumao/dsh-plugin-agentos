/**
 * keys.ts — 同 upstream 多 key 故障轮转池 KeyPool（设计书 §29.4-15，模块纯内核版）
 *
 * 设计条款：DESIGN.md §29.4-15（多 key 故障轮转：同 upstream 多 apiKeyEnv；
 * **只做故障轮转、不做负载轮转**——轮转 = 主动接受冷缓存；401/403 → key 停用；
 * per-key 429 → 冷却 + 轮转；60s 复活冷却；审计事件 KEY_FAILOVER / KEY_DISABLED /
 * KEY_POOL_EXHAUSTED（本模块另发 KEY_COOLDOWN / KEY_REVIVED 细粒度事件，供
 * stats/审计按需订阅）；单 key 逐位退化现状）、§14.2（key 纪律：任何快照 /
 * 事件**不得包含 key 明文**——只有 name；name = env 变量名或 inline:N 序号；
 * value 只进内存，构造时拷贝，出口一律不落）。
 *
 * 状态机（per-key 三态）：
 *   active ──401/403──▶ disabled（永久，进程生命周期内，永不复活）
 *   active ──429──────▶ cooldown（reviveMs 默认 60_000ms，到期惰性复活 → active）
 *   cooldown ──401/403─▶ disabled（鉴权死因优先于限流冷却：key 已不可用，冷却无意义）
 *
 * 轮转语义（§29.4-15 故障轮转）：首选 = 环形游标指向的 key，pick() 稳定返回它
 * 直到其失败——成功永不改变首选（负载轮转 = 主动接受冷缓存，明确不做）。
 * 首选失败（onAuthFailure / onRateLimited）时按配置序向「下一个可用 key」轮转
 * （环形，冷却 / 停用者跳过），发 KEY_FAILOVER（key = 转往的新 key，
 * from = 失败的原首选）；非首选失败只记自身状态、不轮转（细则 5）。
 * 首选位只在故障轮转与实际 pick 时按环形序确定：复活者不主动抢占首选，
 * 只在环形扫描轮到它时重新入列（细则 4）。
 *
 * 全灭语义（细则 1）：所有 key disabled 或在冷却 → pick() 返回 null 并发一次
 * KEY_POOL_EXHAUSTED（重复 pick 不重发）；任一 key 复活即复位该旗标——
 * 再次全灭可再发。
 *
 * 单 key 逐位退化（细则 3，关键）：keys.length === 1 时事件照发、内部状态照记，
 * 但 pick() 恒返回该唯一 key（绝不返回 null）、activeCount() 恒返回 1——单 key
 * 时网关行为与无池现状完全一致：sem 不因 key 状态缩水到 0 卡死网关，
 * 401/429 由上层透传 / 吸收逻辑处理。
 * ⚠️ 接线含义（v0.15.1 定版，2026-10-31 真机实锤）：「行为与无池现状完全一致」
 * 要求网关**不得**对单 key upstream 设 sem 封顶——单 key activeCount() 恒 1，
 * 若照协议 3 照设会把 effectiveSemLimit 钳到 min(concurrency, 1)=1（整网关在途
 * ≤1，10 子代理全串行）。gateway.ts 接线已加 `keys.length > 1` 守卫；本模块
 * activeCount() 单 key 返 1 的契约不变（它描述池内可用 key 数，不描述上游账号
 * 的真实并发额度）。
 *
 * 时间语义：全惰性时间翻转（同 circuit.ts 纪律），不持定时器；冷却到期在
 * pick / activeCount / snapshot 及事件入口检查注入时钟时复活，复活发一次
 * KEY_REVIVED；disabled 永不复活。
 *
 * 幂等（细则 5）：对已 disabled 的 key 重复 onAuthFailure 不重复发事件；
 * 对冷却中的 key 重复 onRateLimited 不延长冷却窗、不重发事件（同一冷却窗内
 * 的杂散在途 429 不作为新鲜证据）；未知 name 一律防御性忽略（接线层喂错
 * 不炸热路径）。
 *
 * 零依赖：不 import 任何模块（连 node: 内置也不需要）；类型本地定义，
 * 架构师合并时统一收编进 types.ts。
 */

/** 审计事件类型（§29.4-15 三类 + 冷却/复活细粒度两类）。 */
export type KeyPoolEventType =
  | 'KEY_FAILOVER'       // 首选失败 → 轮转到下一可用 key
  | 'KEY_DISABLED'       // 401/403 → key 永久停用
  | 'KEY_COOLDOWN'       // 429 → key 进 reviveMs 冷却
  | 'KEY_REVIVED'        // 冷却到期惰性复活
  | 'KEY_POOL_EXHAUSTED' // 全灭：无可用 key（pick 将返回 null）

/** KeyPool 审计事件。key/from 只含 name，绝不含 value（§14.2）。 */
export interface KeyPoolEvent {
  type: KeyPoolEventType;
  /** 事件主语：FAILOVER = 转往的新 key；其余 = 事件涉及的 key（name）。 */
  key: string;
  /** FAILOVER 时的原首选 key（name）；其余事件缺省。 */
  from?: string;
  /** 人类可读的触发因（'auth-401-403' / 'rate-429' / 全灭时可用面计数）。 */
  detail?: string;
  /** 事件时刻（注入时钟）。 */
  t: number;
}

export interface KeyPoolOptions {
  /** 有序 key 表（顺序 = 配置序；value 只进内存，绝不进事件/快照）。 */
  keys: Array<{ name: string; value: string }>;
  /** 429 冷却复活窗，默认 60_000ms。 */
  reviveMs?: number;
  /** 注入时钟（测试确定性；默认 Date.now）。 */
  now?: () => number;
  onEvent?: (e: KeyPoolEvent) => void;
}

/** 单 key 观测快照：只有 name 不含 value（§14.2）。 */
export interface KeySnapshot {
  name: string;
  state: 'active' | 'cooldown' | 'disabled';
  /** cooldown 态剩余 ms；active / disabled 恒 0。 */
  cooldownRemainingMs: number;
}

/** 内部条目：构造时从入参拷贝（value 只进本表内存）。 */
interface KeyEntry {
  name: string;
  value: string;
  state: 'active' | 'cooldown' | 'disabled';
  /** 冷却到期时刻_ms；0 = 无冷却。 */
  cooldownUntil: number;
}

/** 429 冷却复活窗默认值（§29.4-15：60s）。 */
const DEFAULT_REVIVE_MS = 60_000;

/**
 * KeyPool — 同 upstream 多 key 故障轮转池（§29.4-15 字面规格）。
 *
 * 调用方（架构师接线）协议：
 *   1. 每个 upstream 一池；keys 顺序 = 配置序（apiKeyEnvs 归一化产物）；
 *   2. 转发前 pick() 取 key；401/403 → onAuthFailure(name)；per-key 429 →
 *      onRateLimited(name)；成功 → onSuccess(name)（无操作，见上）；
 *   3. upstream 并发上限 = activeCount()（可用 key 数）——**仅多 key upstream 接线
 *      此封顶**；单 key upstream 不封顶（回落 gateway concurrency/AIMD，细则 3
 *      「与无池现状一致」；v0.15.1 修正——旧文「单 key 恒 1」被照搬接线，把
 *      enforce 网关有效并发钳到 1，见 gateway.ts 块注与 DESIGN §29.5-㉓）。
 */
export class KeyPool {
  private readonly entries: KeyEntry[];
  private readonly reviveMs: number;
  private readonly nowFn: () => number;
  private readonly onEventFn: ((e: KeyPoolEvent) => void) | null;

  /** 环形游标：当前首选 key 在 entries 中的下标（配置序首选位）。 */
  private cursor = 0;
  /** 全灭已上报旗标：KEY_POOL_EXHAUSTED 只发一次，复活即复位（细则 1）。 */
  private exhaustedReported = false;

  constructor(opts: KeyPoolOptions) {
    if (!Array.isArray(opts.keys) || opts.keys.length === 0) {
      throw new Error('KeyPool: keys 不能为空数组（每 upstream 至少一个 key，§29.4-15）');
    }
    const seen = new Set<string>();
    for (const k of opts.keys) {
      if (seen.has(k.name)) {
        throw new Error('KeyPool: key name 重复：' + k.name + '（name 是唯一标识，§14.2）');
      }
      seen.add(k.name);
    }
    this.entries = opts.keys.map((k) => ({
      name: k.name,
      value: k.value, // 只进内存；出口（事件/快照）一律不落（§14.2）
      state: 'active' as const,
      cooldownUntil: 0,
    }));
    this.reviveMs = positiveOr(opts.reviveMs, DEFAULT_REVIVE_MS);
    this.nowFn = opts.now ?? Date.now;
    this.onEventFn = opts.onEvent ?? null;
  }

  /**
   * 当前首选可用 key；无可用 → null。
   * 不做负载轮转：首选稳定直到其失败（成功不移动游标）。
   * 单 key 退化（细则 3）：恒返回该唯一 key，绝不返回 null。
   */
  pick(): { name: string; value: string } | null {
    const now = this.nowFn();
    this.lazilyRevive(now);
    if (this.entries.length === 1) {
      const only = this.entries[0];
      return only ? { name: only.name, value: only.value } : null;
    }
    const idx = this.nextActiveFrom(this.cursor);
    if (idx < 0) {
      if (!this.exhaustedReported) {
        this.exhaustedReported = true;
        const preferred = this.entries[this.cursor];
        let cooling = 0;
        let dead = 0;
        for (const e of this.entries) {
          if (e.state === 'cooldown') cooling++;
          else if (e.state === 'disabled') dead++;
        }
        this.emit(
          'KEY_POOL_EXHAUSTED',
          preferred ? preferred.name : '',
          undefined,
          'no-key-available cooldown=' + cooling + ' disabled=' + dead,
        );
      }
      return null;
    }
    this.cursor = idx; // 首选落定：后续 pick 稳定返回它，直到其失败
    const e = this.entries[idx];
    return e ? { name: e.name, value: e.value } : null;
  }

  /**
   * 可用 key 数（active + 冷却到期惰性复活者）；架构师用作 upstream sem 上限。
   * 单 key 退化（细则 3）：恒返回 1——sem 不因 key 状态缩水到 0（现状语义）。
   */
  activeCount(): number {
    const now = this.nowFn();
    this.lazilyRevive(now);
    if (this.entries.length === 1) return 1;
    let n = 0;
    for (const e of this.entries) {
      if (e.state === 'active') n++;
    }
    return n;
  }

  /**
   * 401/403：该 key 永久停用（KEY_DISABLED），若是首选则轮转到下一可用
   * （KEY_FAILOVER）。对已 disabled 者幂等（细则 5）；冷却中的 key 鉴权失败
   * 直接升级停用（死因优先）。停用是永久的（进程生命周期内，细则 4）。
   */
  onAuthFailure(name: string): void {
    const now = this.nowFn();
    this.lazilyRevive(now);
    const e = this.findByName(name);
    if (!e) return; // 未知 name：防御性忽略（细则外，接线层喂错不炸热路径）
    if (e.entry.state === 'disabled') return; // 幂等（细则 5）
    e.entry.state = 'disabled';
    e.entry.cooldownUntil = 0;
    this.emit('KEY_DISABLED', e.entry.name, undefined, 'auth-401-403');
    this.failoverIfPreferred(e.entry, e.index, 'auth-401-403');
  }

  /**
   * 429：该 key 进冷却 reviveMs（KEY_COOLDOWN），若是首选则轮转（KEY_FAILOVER）。
   * 对 disabled（终态，杂散在途 429 不影响）与已在冷却中的 key（细则 5 幂等：
   * 不延长、不重发）均 no-op；非首选只冷却不轮转（细则 5）。
   */
  onRateLimited(name: string): void {
    const now = this.nowFn();
    this.lazilyRevive(now);
    const found = this.findByName(name);
    if (!found) return;
    const e = found.entry;
    if (e.state !== 'active') return; // disabled 终态 / cooldown 幂等（细则 5）
    e.state = 'cooldown';
    e.cooldownUntil = now + this.reviveMs;
    this.emit('KEY_COOLDOWN', e.name, undefined, 'rate-429');
    this.failoverIfPreferred(e, found.index, 'rate-429');
  }

  /**
   * 成功：无操作——设计有意行为（§29.4-15：只做故障轮转不做负载轮转，
   * 轮转 = 主动接受冷缓存）。成功不改变首选、不重置任何状态、不发事件；
   * 轮转仅由故障（401/403/429）驱动。
   */
  onSuccess(_name: string): void {
    /* 有意的空实现：见方法 JSDoc（§29.4-15 负载轮转非目标）。 */
  }

  /**
   * 全池观测快照（配置序；§14.2：不含 value）。先做惰性复活——冷却到期者
   * 以 active 态、cooldownRemainingMs=0 呈现；disabled 恒 0（细则 6）。
   */
  snapshot(): KeySnapshot[] {
    const now = this.nowFn();
    this.lazilyRevive(now);
    return this.entries.map((e) => ({
      name: e.name,
      state: e.state,
      cooldownRemainingMs: e.state === 'cooldown' ? Math.max(0, e.cooldownUntil - now) : 0,
    }));
  }

  // ---------- 内部 ----------

  /** 惰性复活：冷却到期 → active，发一次 KEY_REVIVED，并复位全灭旗标（细则 1/4）。 */
  private lazilyRevive(now: number): void {
    for (const e of this.entries) {
      if (e.state === 'cooldown' && now >= e.cooldownUntil) {
        e.state = 'active';
        e.cooldownUntil = 0;
        this.exhaustedReported = false; // 复活即恢复：全灭事件状态复位
        this.emit('KEY_REVIVED', e.name, undefined, 'cooldown-expired');
      }
    }
  }

  /** 环形扫描：从 start（含）起按配置序找首个 active 者，无则 -1。 */
  private nextActiveFrom(start: number): number {
    const n = this.entries.length;
    for (let i = 0; i < n; i++) {
      const idx = (start + i) % n;
      const e = this.entries[idx];
      if (e && e.state === 'active') return idx;
    }
    return -1;
  }

  /** 首选失败时的轮转：仅当失败者正是首选位；发 KEY_FAILOVER 并前移游标。 */
  private failoverIfPreferred(failed: KeyEntry, failedIdx: number, detail: string): void {
    if (failedIdx !== this.cursor) return; // 非首选：只记状态不轮转（细则 5）
    const next = this.nextActiveFrom(failedIdx);
    if (next < 0) return; // 无处可转：不发 FAILOVER；pick 时上报 POOL_EXHAUSTED
    this.cursor = next;
    const target = this.entries[next];
    if (target) this.emit('KEY_FAILOVER', target.name, failed.name, detail);
  }

  private findByName(name: string): { entry: KeyEntry; index: number } | null {
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e && e.name === name) return { entry: e, index: i };
    }
    return null;
  }

  /** 事件出口：只含 name 不含 value（§14.2）；可选字段仅在有时才落键。 */
  private emit(type: KeyPoolEventType, key: string, from?: string, detail?: string): void {
    if (!this.onEventFn) return;
    const e: KeyPoolEvent = { type, key, t: this.nowFn() };
    if (from !== undefined) e.from = from;
    if (detail !== undefined) e.detail = detail;
    this.onEventFn(e);
  }
}

/** 数值参数兜底：非有限/非正数退默认（构造期静默钳制，同 circuit.ts）。 */
function positiveOr(v: number | undefined, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  return fallback;
}
