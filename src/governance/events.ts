/**
 * events.ts — AgentosBus 宿主总线（设计书 §29.4-1 统一事件总线 / 中断向量表，P8 内核）
 *
 * 边界声明：这是**插件级宿主总线**（收拢网关 pendingSignal、console notify、
 * mem 回收通知等跨模块事件面，§29.4-1），不是 src/gateway/events.ts 那个
 * **网关进程内**类型化事件流——后者是本总线的上游供数源之一，P8 桥接器
 * （不归本模块）订阅网关事件流转发进来；两者命名相近但职责不同。
 *
 * 八频道收拢面（§29.4-1 表条目 1，消费者背景 §10 任务管理器 / C7 哨兵 /
 * §29.4-2 预算 / §29.4-4 对账）：
 *   gateway | console | mem | budget | reconcile | sentinel | taskmgr | control
 *
 * 纪律（本文件即契约）：
 *  - publish 同步分发、**发布永不阻塞**：单订阅者抛错被隔离（计数进 snapshot），
 *    不反噬发布方、不影响其他订阅者（同 gateway/events.ts §2.2 纪律）；
 *  - 每频道有界重放环 BUS_RING_CAPACITY=512（新→旧）；内存上界 = 8×512 条事件，
 *    慢消费者补放（since）量同样有界：单次 subscribe 补放 ≤ BUS_RING_CAPACITY 条
 *    （取最近的，时间升序补放）；
 *  - 订阅 pattern 三态：'channel:type' 精确 / 'channel/＊' 频道全收 / '＊/＊' 全部
 *    （本注释以全角星号书写通配符，防块注释提前闭合——契约同源纪律）；
 *    其余形状 subscribe 即抛（配置错误要响亮，§13.1 同源纪律）；
 *  - 事件形状 { type, t, data? }：t 由总线在 publish 时打点（时钟可注入）；
 *    data 缺省时不落键。载荷纪律沿用 §14.2：**永不携带** API key、Authorization
 *    头、提示词与补全内容（发布方责任，总线只做管道）。
 *
 * 时间语义：全时钟注入（同 keys.ts / aimd.ts 纪律），无后台定时器——重放环是
 * 被动缓冲，发布时腾位；dispose 后 publish/subscribe 均为安全 no-op。
 *
 * 零依赖：不 import 任何模块（连 node: 内置也不需要）。
 */

/** 八频道注册表（§29.4-1 收拢面；扩频道 = 只增不改，消费者兼容）。 */
export const BUS_CHANNELS = ['gateway', 'console', 'mem', 'budget', 'reconcile', 'sentinel', 'taskmgr', 'control'] as const;

/** 频道名类型。 */
export type BusChannel = (typeof BUS_CHANNELS)[number];

/** 总线事件（§29.4-1）：type 由发布方给，t 由总线打点，data 可选。 */
export interface BusEvent {
  /** 事件类型（频道内自由命名，如 'usage' / 'notify' / 'reclaim'）。 */
  type: string;
  /** 事件时刻 ms（publish 时总线按注入时钟打点，订阅方不信任本地钟）。 */
  t: number;
  /** 载荷（§14.2 脱敏纪律由发布方负责）；缺省时不落键。 */
  data?: unknown;
}

/**
 * 订阅 pattern（三态，本文件即契约；通配以全角星号书写防块注释闭合）：
 *   'channel:type' 精确 ｜ 'channel/＊' 频道全收 ｜ '＊/＊' 全部。
 */
export type BusPattern = string;

/** 重放环容量（§29.4-1 有界重放：每频道 512，新→旧）。 */
export const BUS_RING_CAPACITY = 512;

/** 单频道观测快照。 */
export interface BusChannelSnapshot {
  /** 重放环当前深度（≤ BUS_RING_CAPACITY）。 */
  ringDepth: number;
  /** 订阅本频道的订阅者数（含 '＊/＊' 全局者）。 */
  subscribers: number;
  /** 本频道累计发布条数。 */
  published: number;
}

/** 总线观测快照（snapshot()）。 */
export interface BusSnapshot {
  /** 八频道逐个观测（键序 = BUS_CHANNELS）。 */
  channels: Record<BusChannel, BusChannelSnapshot>;
  /** 当前订阅者总数。 */
  subscribers: number;
  /** 慢消费者隔离错误累计数（单订阅者抛错计一次，不反噬发布方）。 */
  isolatedErrors: number;
  /** 全总线累计发布条数。 */
  published: number;
  /** 是否已 dispose（dispose 后 publish/subscribe 为安全 no-op）。 */
  disposed: boolean;
}

/** 构造参数（时钟注入，同 keys.ts / aimd.ts 纪律）。 */
export interface AgentosBusOptions {
  /** 注入时钟（测试确定性；默认 Date.now）。 */
  now?: () => number;
}

/** 内部订阅者条目。 */
interface Subscription {
  /** 频道匹配域；'*' = 全频道（仅 '＊/＊' pattern）。 */
  channel: BusChannel | '*';
  /** 类型匹配域；'*' = 频道全收。 */
  type: string | '*';
  handler: (e: BusEvent) => void;
  /** 该订阅者自身被隔离的抛错次数。 */
  errors: number;
  /** 已退订（重放循环中退订自身时防继续投递）。 */
  dead: boolean;
}

/**
 * 解析订阅 pattern（三态字面规格，其余形状一律抛错）：
 *  - 精确形 'channel:type'：冒号分隔，频道位必须是 BUS_CHANNELS 之一，
 *    类型位非空（可含后续冒号，如 'gateway:a:b' 的类型即 'a:b'）；
 *  - 通配形 'channel/＊' 与 '＊/＊'：斜杠分隔且类型位必须是 '*'；频道位为
 *    具名频道（频道全收）或 '*'（全收）；
 *  - 其余形状（无分隔符 / 两处分隔符混用 / 'channel/type' 斜杠精确形等）
 *    一律抛错——三态之外的形状不存在。
 */
function parsePattern(pattern: string): { channel: BusChannel | '*'; type: string | '*' } {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('AgentosBus: pattern 必须是非空字符串（三态：channel:type / channel/星 / 星/星）');
  }
  const slash = pattern.indexOf('/');
  const colon = pattern.indexOf(':');
  if (slash >= 0) {
    // 通配形：唯一 '/' 且类型位恰为 '*'
    if (pattern.indexOf('/', slash + 1) >= 0 || colon >= 0) {
      throw new Error('AgentosBus: pattern 含 "/" 时必须是 channel/* 或 */* 通配形：' + pattern);
    }
    const ch = pattern.slice(0, slash);
    const ty = pattern.slice(slash + 1);
    if (ty !== '*') {
      throw new Error('AgentosBus: pattern 含 "/" 时类型位必须是 "*"（精确订阅用冒号 channel:type）：' + pattern);
    }
    if (ch === '*') return { channel: '*', type: '*' };
    if ((BUS_CHANNELS as readonly string[]).includes(ch)) return { channel: ch as BusChannel, type: '*' };
    throw new Error('AgentosBus: 未知频道 "' + ch + '"（合法频道：' + BUS_CHANNELS.join('|') + '）');
  }
  if (colon > 0) {
    // 精确形：'channel:type'
    const ch = pattern.slice(0, colon);
    const ty = pattern.slice(colon + 1);
    if (ch === '*' || ty === '') {
      throw new Error('AgentosBus: 全收订阅只支持 */*，精确订阅频道位不能是 "*" 且类型位非空：' + pattern);
    }
    if (!(BUS_CHANNELS as readonly string[]).includes(ch)) {
      throw new Error('AgentosBus: 未知频道 "' + ch + '"（合法频道：' + BUS_CHANNELS.join('|') + '）');
    }
    return { channel: ch as BusChannel, type: ty };
  }
  throw new Error('AgentosBus: pattern 缺分隔符（精确用 channel:type，通配用 channel/* 或 */*）：' + pattern);
}

/** pattern 匹配（发布热路径，纯比较）。 */
function matches(sub: Subscription, channel: BusChannel, type: string): boolean {
  if (sub.channel !== '*' && sub.channel !== channel) return false;
  if (sub.type !== '*' && sub.type !== type) return false;
  return true;
}

/**
 * AgentosBus — 宿主统一事件总线（§29.4-1 中断向量表，字面规格）。
 *
 * 调用方协议（架构师接线）：
 *   1. 桥接器把网关事件流（gateway/events.ts）转发为 bus.publish('gateway', ...)；
 *      console notify → 'console'、mem 回收 → 'mem'、预算暂停 → 'budget'、
 *      对账告警 → 'reconcile'、哨兵 → 'sentinel'、任务管理器 → 'taskmgr'；
 *   2. 消费方 subscribe(pattern, handler, { since })：先补放重放环中 t > since
 *      的历史（时间升序、过同一 handler、至多 BUS_RING_CAPACITY 条），再进实时流；
 *   3. 退订用 subscribe 返回的函数（幂等安全）。
 */
export class AgentosBus {
  private readonly nowFn: () => number;
  /** 每频道重放环：下标 0 = 最新（新→旧），容量 BUS_RING_CAPACITY。 */
  private readonly rings = new Map<BusChannel, BusEvent[]>();
  private readonly subs: Subscription[] = [];
  private isolatedErrors = 0;
  private publishedTotal = 0;
  private readonly publishedByChannel = new Map<BusChannel, number>();
  private disposed = false;

  constructor(opts: AgentosBusOptions = {}) {
    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    for (const ch of BUS_CHANNELS) {
      this.rings.set(ch, []);
      this.publishedByChannel.set(ch, 0);
    }
  }

  /**
   * 发布：同步分发、永不阻塞。单订阅者抛错被隔离（各自 errors + 总账
   * isolatedErrors 各计一次），其余订阅者照常收、发布方不感知。
   * 未知频道抛错（发布方接线错误要响亮）；dispose 后为 no-op。
   * 事件对象同帧共享给全部订阅者与重放环（订阅方不得改写——管道纪律）。
   */
  publish(channel: BusChannel, type: string, data?: unknown): void {
    if (!(BUS_CHANNELS as readonly string[]).includes(channel)) {
      throw new Error('AgentosBus: publish 未知频道 "' + String(channel) + '"');
    }
    if (this.disposed) return; // dispose 后安全 no-op（停机序不炸桥接器）
    const e: BusEvent = { type, t: this.nowFn() };
    if (data !== undefined) e.data = data;
    // 入重放环（新→旧）：头插，超容量从最老端裁剪。
    const ring = this.rings.get(channel);
    if (ring) {
      ring.unshift(e);
      if (ring.length > BUS_RING_CAPACITY) ring.length = BUS_RING_CAPACITY;
    }
    const n = (this.publishedByChannel.get(channel) ?? 0) + 1;
    this.publishedByChannel.set(channel, n);
    this.publishedTotal++;
    // 同步分发：迭代订阅者数组副本——handler 内 subscribe/unsubscribe 不扰动本帧。
    const targets = this.subs.filter((sub) => matches(sub, channel, type));
    for (const sub of targets) {
      if (sub.dead) continue;
      try {
        sub.handler(e);
      } catch {
        sub.errors++;
        this.isolatedErrors++; // 慢消费者隔离：吞掉，不反噬发布方（§29.4-1）
      }
    }
  }

  /**
   * 订阅：返回退订函数（幂等安全）。opts.since 给出时先补放重放环中
   * t > since 且匹配 pattern 的历史事件——时间升序、过同一 handler、
   * 至多 BUS_RING_CAPACITY 条（超限取最近的）——再进入实时流。
   * 补放期间该订阅者抛错同样被隔离计数；补放循环中退订自身则停止补放。
   * 同一 (pattern, handler) 重复 subscribe 视为两个独立订阅（各自 since 语义）。
   */
  subscribe(pattern: string, handler: (e: BusEvent) => void, opts?: { since?: number }): () => void {
    if (this.disposed) return () => {}; // dispose 后订阅 no-op 化（返回安全退订函数）
    const parsed = parsePattern(pattern);
    if (typeof handler !== 'function') throw new Error('AgentosBus: handler 必须是函数');
    const sub: Subscription = { channel: parsed.channel, type: parsed.type, handler, errors: 0, dead: false };
    this.subs.push(sub);
    if (opts && typeof opts.since === 'number' && Number.isFinite(opts.since)) {
      this.replay(sub, opts.since);
    }
    return () => {
      if (sub.dead) return;
      sub.dead = true;
      const i = this.subs.indexOf(sub);
      if (i >= 0) this.subs.splice(i, 1);
    };
  }

  /** 全总线观测快照（channels 逐频道环深/订阅数/发布数 + 隔离错误总账）。 */
  snapshot(): BusSnapshot {
    const channels = {} as Record<BusChannel, BusChannelSnapshot>;
    for (const ch of BUS_CHANNELS) {
      channels[ch] = {
        ringDepth: this.rings.get(ch)?.length ?? 0,
        subscribers: this.subs.filter((s) => s.channel === '*' || s.channel === ch).length,
        published: this.publishedByChannel.get(ch) ?? 0,
      };
    }
    return {
      channels,
      subscribers: this.subs.length,
      isolatedErrors: this.isolatedErrors,
      published: this.publishedTotal,
      disposed: this.disposed,
    };
  }

  /** 停机：清空全部重放环与订阅（订阅者置 dead，退订函数保持安全 no-op）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const ring of this.rings.values()) ring.length = 0;
    for (const sub of this.subs) sub.dead = true;
    this.subs.length = 0;
    for (const ch of BUS_CHANNELS) this.publishedByChannel.set(ch, 0);
    this.publishedTotal = 0;
    this.isolatedErrors = 0;
  }

  // ---------- 内部 ----------

  /** since 补放：收集匹配历史（t > since），升序投递，超容量截取最近的。 */
  private replay(sub: Subscription, since: number): void {
    const collected: BusEvent[] = [];
    for (const [ch, ring] of this.rings) {
      if (sub.channel !== '*' && sub.channel !== ch) continue;
      // 环是新→旧（下标 0 最新、t 递减）：先找截断点 = 首个 t <= since 的下标，
      // 再从截断点往回（旧→新）收集——同环内即使 t 全等（同毫秒发布）也保时序。
      let cut = ring.length;
      for (let i = 0; i < ring.length; i++) {
        const e = ring[i];
        if (!e || e.t <= since) {
          cut = i;
          break;
        }
      }
      for (let i = cut - 1; i >= 0; i--) {
        const e = ring[i];
        if (!e) continue;
        if (sub.type === '*' || sub.type === e.type) collected.push(e);
      }
    }
    if (collected.length === 0) return;
    collected.sort((a, b) => a.t - b.t); // V8 稳定排序：同 t 保持环序
    const bounded =
      collected.length > BUS_RING_CAPACITY ? collected.slice(collected.length - BUS_RING_CAPACITY) : collected;
    for (const e of bounded) {
      if (sub.dead) return; // 补放中退订自身：立即停（不进实时流——已 dead）
      try {
        sub.handler(e);
      } catch {
        sub.errors++;
        this.isolatedErrors++;
      }
    }
  }
}
