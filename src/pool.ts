/**
 * pool.ts — 多 upstream 调度 PoolManager：缓存亲和 + big.LITTLE + 有界负载 +
 * work-steal + 绑定表持久化（设计书 §5.8.3「P2.5 实装注记」的权威实现级落地）。
 *
 * 条款对照（§5.8.3 逐条，行为以注记为准）：
 * - 绑定键：session-chain 档 `sess:<头原文>`（缺头降前缀档）；prefix 档
 *   `pfx:<sha256(JSON.stringify(messages) 前 prefixBytes 字节) 前 16 hex>`；
 *   messages 非数组/序列化失败 → 不绑定（每请求现选，走 pow2）。
 * - 会话盐子键：prefix 类带会话头时键恒落 `pfx:<hash>:sess:<sid>`（每会话独立
 *   绑定）；盐子键的「存在」不随热类翻转，热类只决定新键的放置走 pow2 还是类哈希
 *   （热类翻转绝不搬既有绑定，防 CACHE_MIGRATE 风暴，§28-F7）。
 * - 类温度（hot）在每次路由评估（resolvePoolForRequest 入口处 refreshHot，不止
 *   放置时）；滞回：share > boundedLoad×均值 → hot；share ≤ 均值 → 解除；区间内
 *   保持原态。口径：share = 该类在单成员上的最大绑定键数（塌缩信号，F7）；
 *   均值 = max(1, 池总绑定键数 ÷ 池成员数)（下限 1 防早期抖动）。
 * - 放置：候选 = 可用成员（熔断 open / 无注册记录者排除；全不可用回退全表）；
 *   hot 类与未绑定请求走 pow2（随机取二选较空），常温类走类哈希 T（确定性）；
 *   θ 检查：当选成员瞬时负载 busy+queue ≥ loadMargin × sem.current → 改派池内
 *   最空成员（对类哈希初选与 pow2 当选者通用）。**绑定命中同样受 θ 复查**
 *   （v0.20.1 A-D1：此前「命中不做 θ 改派」让绑定成员被打满后同会话请求只会
 *   排队至超时、cacheMigrate 恒 0，§5.8.1「缓存命中最优 upstream 但 load≥0.8
 *   改派最空者」不成立——2026-11-01 核验实证）。防漂移风暴的机制改为「绑定
 *   随迁」：改派即重写绑定（sticky 到新成员，事件 why='theta-drift'），下一
 *   请求直接命中新成员——稳态零迁移前提保持；全池同负载（最空者 = 命中者）
 *   不迁移、维持排队语义。
 * - CACHE_MIGRATE 计数定版：仅 unbound-failover（绑定成员熔断/不在注册表）、
 *   drift（同 sid 后续请求换成员；一次请求可同时命中两类，各计一次）、escalate、
 *   theta-drift（v0.20.1 A-D1，绑定命中 θ 改派）四类；首次绑定 / 热类疏散 /
 *   pow2 新放置一律不计数。事件载荷
 *   `{t, pool, key8, from, to, why}`（key8 = 键前 8 字符）。
 * - 反馈升级（§5.8.2）：decideEscalation 纯谓词（attempt ≥ escalateAfterRetries
 *   且当前成员属 little 且存在可用 big → 升级决定）+ pickEscalateTarget（可用
 *   big 成员选取）+ applyEscalation（绑定随迁 big 池 + 计 escalate）；单向不降级
 *   由 resolvePoolForRequest 的跨池采纳实现（名义 little 池无本键绑定而某 big
 *   池有 → 驻留 big）。429 契约见 decideEscalation JSDoc。
 * - work-steal（§5.8.2）：canSteal 纯谓词（batch + quality-tolerant + little 池
 *   拥堵 + 某 big 池全员队列空且有 busy 小于 sem 成员 + 借用并发低于
 *   max(1, floor(workStealMaxShare × C_big))）+ acquireBorrow/releaseBorrow 额度
 *   记账；借用一次性、离场还额度、不写绑定不计迁移——真实改派是调用方的事。
 * - 类型路由（§5.8.3）：x-agentos-pool 显式点名池（合法才认，非法忽略走路径
 *   寻址）；resolvePoolForRequest 第三参 viaAlias 承接「路径 alias 命中池表」；
 *   池分支 resolve 先于去重/身份合成（dedup 指纹用路由后成员 id，由调用方保证）。
 * - 持久化三形态（§5.8.3 debounce 落盘 + §14 pools.<id>.persistPath）：文件格式
 *   {version:1, bindings:[{k,member,t}]}（io 注入，缺省 node:fs/promises）。
 *   ① {path}：单池管理器落单文件（注记定版格式逐字节一致）；
 *   ② {path, poolId}：多池管理器指定本文件归属池（行内追加 pool 字段防互踩，
 *   加载端双向兼容——无 pool 字段的行归 persist 池）；
 *   ③ {perPool}（poolId → 绝对路径）：多池各落各文件（§14「多池缺省
 *   pool.<id>.json 防互踩」的落地形态；与 path 同给时 perPool 优先）——每个文件
 *   都是注记定版的单池文件，boot 加载损坏/版本不符**只丢该池**（告警带池 id）、
 *   他池不受影响；落盘按池内容脏检——哪个池的绑定变脏写哪个池的文件，debounce
 *   合并一次落盘多文件。
 *   boot 加载丢弃未知成员行；损坏/版本不匹配 → 以空表启动（stderr 留痕），绝不
 *   抛错拒启；写失败仅告警钩子。
 *
 * 接线建议（供 gateway 合并参考，本模块不改冻结区）：网关请求入口先
 * resolvePoolForRequest 再去重/身份合成；升级入口在重试终态处（Gate1 final-error
 * 且 attempt 达阈值 → decideEscalation → applyEscalation → 换 big 成员重发、
 * prio 提 high）；/scheduler/stats 顶层 affinity 键挂 affinityView()；成员实况由
 * 网关每请求经 updateMembers 注入纯记录快照。
 *
 * 多 key 轮转（§29.4-15，keys.ts，本批不实现）：接口预留——成员记录可后续追加
 * keyHealth 一类字段并按 breakerOpen 同语义排除即可，绑定与 key 维度正交。
 *
 * 零运行时依赖：仅 node:crypto / node:fs/promises（node: 内置）。
 */
import { createHash } from 'node:crypto';
import { readFile as fsReadFile, rename as fsRename, writeFile as fsWriteFile } from 'node:fs/promises';

// ---------- 本地类型（types.ts 属冻结区，按约定在本模块内定义，架构师合并时统一收编） ----------

/** 池/成员的 big.LITTLE 类（§5.8.2）。 */
export type PoolMemberClass = 'big' | 'little';

/** 亲和档位（§14 routing.affinity：session-chain 头档 | prefix-hash 降级档，缺省降级档）。 */
export type PoolAffinityMode = 'session-chain' | 'prefix-hash';

/** 请求头容器（与 identityOf 的 headers 形状一致；键大小写不敏感取值）。 */
export type HeaderMap = Record<string, string | string[] | undefined>;

/**
 * 成员注册记录（纯快照，§5.8.3 成员注册表）：由网关从调度器实况构建、经
 * updateMembers 整表注入；id 归一小写。快照之间的活值差异（busy/queue/熔断）
 * 全部由下一次 updateMembers 刷新，本模块不自行采样。
 */
export interface PoolMemberRecord {
  readonly id: string;
  readonly class: PoolMemberClass;
  readonly semCurrent: number;
  readonly busy: number;
  readonly queueLen: number;
  readonly breakerOpen: boolean;
  /** 是否在 upstream alias 注册表（§5.1）中可寻址；false = 路由排除。 */
  readonly inRegistry: boolean;
}

/** 单池配置（§14 pools.<id>；escalateAfterRetries / workStealMaxShare 是管理器级，见 §14 routing）。 */
export interface PoolOptions {
  /** 池别名（路径寻址与 x-agentos-pool 头同域；归一小写）。 */
  readonly id: string;
  /** 池成员 = upstream id 列表（≥1；顺序即注册序）。 */
  readonly members: readonly string[];
  /** 亲和档位；缺省 prefix-hash（§14 缺省降级档）。 */
  readonly affinity?: PoolAffinityMode;
  /** 前缀哈希字节数（F8：全文统一 512B 可配）。 */
  readonly prefixBytes?: number;
  /** θ 负载余量阈值（§5.8.1 SAGA 借鉴，默认 0.8）。 */
  readonly loadMargin?: number;
  /** 有界负载触发阈值（默认 1.25）。 */
  readonly boundedLoad?: number;
  /** 池类声明；缺省由成员记录一致类推导（混合/无记录 → null，§14 class 可为 null）。 */
  readonly class?: PoolMemberClass | null;
}

/** 持久化 io 注入面（缺省 node:fs/promises）。 */
export interface PoolPersistIo {
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  /**
   * 原子改名（v0.7.0 起 tmp+rename 统一与 budget/console 台账同款）；可选——
   * 旧 fake io 只实现两件套时自动退回直写（行为兼容，测试不破）。
   */
  rename?(from: string, to: string): Promise<void>;
}

/**
 * 持久化配置三形态（§14 pools.<id>.persistPath；io / debounceMs 形态通用）：
 * ① `{path}` —— 单池管理器落单文件（注记定版格式逐字节一致）；
 * ② `{path, poolId}` —— 多池管理器指定本文件归属池（行内追加 pool 字段防互踩）；
 * ③ `{perPool}` —— 多池各落各文件（poolId → 绝对路径；§14「多池 pool.<id>.json
 *    防互踩」）。与 path 同时给出时 perPool 优先；perPool 键大小写不敏感（归一
 *    小写对齐池表），未知池键丢弃并告警一次。
 * 路径解析（§14 缺省命名：单池 pool.json / 多池 pool.<id>.json / null 不持久化）
 * 见 pool-persist.ts resolvePoolPersistPaths。
 */
export interface PoolPersistOptions {
  /** 形态 ①② 的文件路径（形态 ③ 可省；legacy 形态缺它视为持久化停用并告警一次）。 */
  readonly path?: string;
  readonly io?: PoolPersistIo;
  /** debounce 毫秒（默认 500，§5.8.3）。 */
  readonly debounceMs?: number;
  /** 多池管理器时指定本文件归属的池；缺省 = 唯一池（无唯一池则持久化停用并告警一次）。 */
  readonly poolId?: string;
  /** 形态 ③（§14 perPool）：poolId → 绝对路径，各池绑定各落各文件。 */
  readonly perPool?: Record<string, string>;
}

/** PoolManager 构造项：池表 + 全局路由参数 + 注入点（now/random/onWarn/persist）。 */
export interface PoolManagerOptions {
  readonly pools?: readonly PoolOptions[];
  /** §14 routing.escalateAfterRetries（默认 2）。 */
  readonly escalateAfterRetries?: number;
  /** §14 routing.workStealMaxShare（默认 0.25；取整 max(1, floor(share × C_big))）。 */
  readonly workStealMaxShare?: number;
  /** 时钟注入（默认 Date.now）。 */
  readonly now?: () => number;
  /** 随机源注入（默认 Math.random；测试可种子化）。 */
  readonly random?: () => number;
  /** 告警钩子（默认写 stderr；持久化损坏/写失败等留痕走这里）。 */
  readonly onWarn?: (message: string) => void;
  /** 绑定表持久化（缺省 = 不落盘，纯内存）。 */
  readonly persist?: PoolPersistOptions;
}

export type CacheMigrateWhy = 'unbound-failover' | 'drift' | 'escalate' | 'theta-drift';

/** cache_migrate 事件载荷（§5.8.3 定版形状；t 为 ISO 串，key8 = 键前 8 字符）。 */
export interface CacheMigrateEvent {
  readonly t: string;
  readonly pool: string;
  readonly key8: string;
  readonly from: string;
  readonly to: string;
  readonly why: CacheMigrateWhy;
}

/** 一次池路由的产出（§5.8.3 resolve 契约）。 */
export interface PoolRouteDecision {
  /** 命中的池 id；无池可路由（无池表 / 头与 alias 都未点名合法池）→ null（调用方回退路径寻址）。 */
  readonly poolId: string | null;
  /** 路由到的成员 id；池成员全灭且无回退 → null（调用方按池不可用回退 alias 寻址）。 */
  readonly memberId: string | null;
  /** 本次使用的绑定键；不绑定（messages 非法/序列化失败）→ null。 */
  readonly bindingKey: string | null;
  /** 本请求产生的 CACHE_MIGRATE 事件（0..2 条）。 */
  readonly events: readonly CacheMigrateEvent[];
}

/** 反馈升级判定输入（§5.8.2；attempt = §5.13 Gate1 失败尝试数，429 不计入——调用方契约）。 */
export interface EscalateInput {
  readonly attempt: number;
  /** 当前成员所属池的类；未知（未绑定/无记录）传 null。 */
  readonly currentMemberClass: PoolMemberClass | null;
  /** 调用方判定的「存在可用 big 池」（或直接用 pickEscalateTarget 的结果非空判定）。 */
  readonly bigAvailable: boolean;
}

/** 升级决定：单向不降级（oneWay 恒 true，本模块无任何降级路径）。 */
export type EscalationDecision =
  | { readonly escalate: false; readonly why: string }
  | {
      readonly escalate: true;
      readonly why: string;
      readonly toClass: 'big';
      /** 换 big 成员重发时请求优先级提到 high（§5.8.2「优先级 +1」的落点）。 */
      readonly priorityAfter: 'high';
      readonly oneWay: true;
    };

/** work-steal 谓词输入（priority/qualityTolerant 由调用方从请求头解读后传入）。 */
export interface StealInput {
  readonly poolId: string;
  /** x-agentos-priority 头值；恒等 'batch' 才可借。 */
  readonly priority?: string;
  /** x-agentos-quality-tolerant 头 === '1' 时传 true。 */
  readonly qualityTolerant?: boolean;
}

/** work-steal 判定产出：allowed 之外附带命中的 big 池/成员与额度快照（审计与改派用）。 */
export interface StealVerdict {
  readonly allowed: boolean;
  readonly why: string;
  readonly bigPoolId: string | null;
  readonly targetMemberId: string | null;
  readonly borrowLimit: number;
  readonly borrowed: number;
}

/** 单池亲和视图（§5.8.3 stats 定版形状；v0.7.0 补 borrow 计数——work-steal 额度可观测）。 */
export interface PoolAffinityView {
  readonly mode: PoolAffinityMode;
  readonly bindings: number;
  readonly hotClasses: readonly string[];
  readonly members: Record<string, { readonly bound: number; readonly windowShare: number }>;
  /** 当前活跃借用数（borrows Map；非 big 池恒 0）。 */
  readonly borrowed: number;
  /** 借用上限 max(1, floor(workStealMaxShare × Σbig 成员 sem))。 */
  readonly borrowLimit: number;
}

/** /scheduler/stats 顶层 affinity 键（cacheMigrate 恒为数字，E6 探测读它）。 */
export interface AffinityView {
  readonly cacheMigrate: number;
  readonly pools: Record<string, PoolAffinityView>;
}

// ---------- 常量与默认值 ----------

/** 会话链头（§5.3 identityOf 同名头；头档 bindingKey 用其原文）。 */
export const SESSION_HEADER = 'x-deepseek-harness-session-id';
/** 类型路由显式点名池的头（§5.8.3；合法才认，非法忽略）。 */
export const POOL_HEADER = 'x-agentos-pool';
/** work-steal 前提头之一：batch 优先级。 */
export const PRIORITY_HEADER = 'x-agentos-priority';
/** work-steal 前提头之一：质量容忍标记（值 '1'）。 */
export const QUALITY_TOLERANT_HEADER = 'x-agentos-quality-tolerant';

export const DEFAULT_PREFIX_BYTES = 512;
export const DEFAULT_LOAD_MARGIN = 0.8;
export const DEFAULT_BOUNDED_LOAD = 1.25;
export const DEFAULT_WORK_STEAL_SHARE = 0.25;
export const DEFAULT_ESCALATE_AFTER_RETRIES = 2;
export const DEFAULT_DEBOUNCE_MS = 500;
const PERSIST_VERSION = 1;
/** 放置滑动窗口容量（windowShare 的分母上限；环形丢最旧）。 */
const WINDOW_CAP = 64;
/** sid→成员 漂移追踪上限（FIFO 逐出，防长会话进程内存无界）。 */
const SID_TRACK_CAP = 4096;
/** 每池绑定表容量上界（AG-18，与 SID_TRACK_CAP 同级的有界纪律）：pfx/sess 键
 * 空间随请求（一次性会话）无界增长，连带落盘文件同步膨胀。超界按 t（绑定
 * 建立/改派时刻）淘汰最老条目——θ 改派随迁会刷新活跃绑定的 t，天然靠后。 */
const BINDING_MAP_CAP = 4096;
/** 最近迁移环形缓冲（C10 CACHE_CHURN 消费用，§29.4-10 ≤32）。 */
const MIGRATION_RING_CAP = 32;

// ---------- 内部结构 ----------

interface PoolState {
  readonly id: string;
  readonly members: string[];
  readonly affinity: PoolAffinityMode;
  readonly prefixBytes: number;
  readonly loadMargin: number;
  readonly boundedLoad: number;
  readonly declaredClass: PoolMemberClass | null;
  /** 绑定表：键 → { member, t }（t 为注入时钟的毫秒值；持久化行同名）。 */
  readonly bindings: Map<string, { member: string; t: number }>;
  /** 最近放置环形窗口（windowShare 分母）。 */
  readonly window: string[];
  /** 类温度滞回状态：类 id → hot 与否（缺省视为 false）。 */
  readonly hot: Map<string, boolean>;
}

// ---------- 小工具 ----------

function getHeader(headers: HeaderMap, name: string): string {
  const direct = headers[name];
  if (typeof direct === 'string' && direct !== '') return direct;
  const lower = headers[name.toLowerCase()];
  if (typeof lower === 'string' && lower !== '') return lower;
  return '';
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isErrno(e: unknown, code: string): boolean {
  return typeof e === 'object' && e !== null && (e as NodeJS.ErrnoException).code === code;
}

/**
 * 键 → 类 id：`pfx:<16hex>` 类的盐子键 `pfx:<16hex>:sess:<sid>` 归并到基类
 * `pfx:<16hex>`（按定长切分，sid 内容含 ':sess:' 也不误判）；sess 键自成一类。
 */
function classOfKey(key: string): string {
  if (key.startsWith('pfx:')) {
    const base = key.slice(0, 4 + 16); // 'pfx:' + 16 hex
    if (key.length > base.length && key.slice(base.length, base.length + 6) === ':sess:') return base;
  }
  return key;
}

const defaultPersistIo: PoolPersistIo = {
  readFile: (path) => fsReadFile(path, 'utf8'),
  writeFile: async (path, data) => {
    await fsWriteFile(path, data, 'utf8');
  },
  rename: async (from, to) => {
    await fsRename(from, to);
  },
};

const defaultWarn = (message: string): void => {
  process.stderr.write(`dsh-agentos pool: ${message}\n`);
};

/**
 * PoolManager —— §5.8.3 P2.5 实装注记的权威实现（多 upstream 调度：缓存亲和 +
 * big.LITTLE + 有界负载 + work-steal + 绑定表持久化）。
 *
 * 纯决策核：不发请求、不持句柄；成员实况由调用方 updateMembers 注入纯记录，
 * 路由/升级/借用判定全部基于该快照，因此测试可完全确定性地驱动。
 */
export class PoolManager {
  private readonly pools = new Map<string, PoolState>();
  private readonly records = new Map<string, PoolMemberRecord>();
  /** sid → 上一次路由成员（drift 判据，§5.8.3 计数类二）。 */
  private readonly lastBySid = new Map<string, string>();
  /** 每 big 池的活跃借用数（work-steal 额度记账；离场 releaseBorrow 归还）。 */
  private readonly borrows = new Map<string, number>();
  private readonly migrationRing: CacheMigrateEvent[] = [];
  private cacheMigrateTotal = 0;

  private readonly now: () => number;
  private readonly random: () => number;
  private readonly warn: (message: string) => void;
  private readonly escalateAfterRetries: number;
  private readonly workStealMaxShare: number;
  private readonly persist: PoolPersistOptions | null;

  private persistTimer: NodeJS.Timeout | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private persistDisabledWarned = false;
  /** 形态 ③（§14 perPool）：poolId(小写) → 绝对路径；非空 = perPool 模式（优先于 path）。 */
  private readonly perPoolPaths: ReadonlyMap<string, string>;
  /** perPool 脏检：poolId → 上次成功落盘内容（内容相同 = 未脏，跳过该池文件）。 */
  private readonly lastWrittenPerPool = new Map<string, string>();

  constructor(opts: PoolManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.warn = opts.onWarn ?? defaultWarn;
    this.escalateAfterRetries = opts.escalateAfterRetries ?? DEFAULT_ESCALATE_AFTER_RETRIES;
    this.workStealMaxShare = opts.workStealMaxShare ?? DEFAULT_WORK_STEAL_SHARE;
    this.persist = opts.persist ?? null;
    for (const p of opts.pools ?? []) {
      const id = p.id.toLowerCase();
      if (id === '' || this.pools.has(id)) {
        this.warn(`pool: ignore invalid or duplicate pool id "${p.id}"`);
        continue;
      }
      const members: string[] = [];
      for (const m of p.members) {
        const mm = m.toLowerCase();
        if (mm !== '' && !members.includes(mm)) members.push(mm);
      }
      this.pools.set(id, {
        id,
        members,
        affinity: p.affinity ?? 'prefix-hash',
        prefixBytes: Math.max(1, Math.floor(p.prefixBytes ?? DEFAULT_PREFIX_BYTES)),
        loadMargin: p.loadMargin ?? DEFAULT_LOAD_MARGIN,
        boundedLoad: p.boundedLoad ?? DEFAULT_BOUNDED_LOAD,
        declaredClass: p.class ?? null,
        bindings: new Map(),
        window: [],
        hot: new Map(),
      });
    }
    // ---- 持久化形态 ③ 接线（§14 pools.<id>.persistPath perPool）：键归一小写对齐
    // 池表，未知池键丢弃并告警一次；非空 map 即启用 perPool 模式（优先于 path 形态）。
    const perPoolPaths = new Map<string, string>();
    for (const [key, path] of Object.entries(this.persist?.perPool ?? {})) {
      const pid = key.toLowerCase();
      if (!this.pools.has(pid)) {
        this.warn(`pool: persist.perPool ignores unknown pool id "${key}"`);
        continue;
      }
      perPoolPaths.set(pid, path);
    }
    this.perPoolPaths = perPoolPaths;
  }

  // ---------- 成员注册表（纯记录注入） ----------

  /** 整表替换成员实况快照（网关每请求从调度器构建；副本注入，与调用方对象脱钩）。 */
  updateMembers(records: readonly PoolMemberRecord[]): void {
    this.records.clear();
    for (const r of records) {
      this.records.set(r.id.toLowerCase(), { ...r, id: r.id.toLowerCase() });
    }
  }

  // ---------- 绑定键（§5.8.3 绑定键 / 会话盐子键） ----------

  /**
   * 绑定写入统一入口（AG-18 有界纪律）：所有运行期绑定写入（首次绑定 / failover
   * 重绑 / θ 改派随迁 / escalate 随迁 / 人工改绑）都走这里；超 BINDING_MAP_CAP
   * 时按 t 淘汰最老条目（O(n) 一次扫描只在满表越界时发生）。boot 加载路径不走
   * 此方法（历史文件如实装载，增长面由运行期写入收口）。
   */
  private setBindingBounded(pool: PoolState, key: string, member: string): void {
    pool.bindings.set(key, { member, t: this.now() });
    if (pool.bindings.size <= BINDING_MAP_CAP) return;
    // 淘汰 t 最老的一条（排除刚写入的本条——假时钟回拨时本条可能 t 最小，
    // 删自己等于白写；宁可删次老也不让本次绑定即写即丢）。
    let victim: string | null = null;
    let victimT = Number.POSITIVE_INFINITY;
    for (const [k, b] of pool.bindings) {
      if (k !== key && b.t < victimT) {
        victimT = b.t;
        victim = k;
      }
    }
    if (victim !== null) pool.bindings.delete(victim);
  }

  /**
   * 计算绑定键与所属类：
   * - session-chain 档且有会话头 → `sess:<sha16(sid)>`（类 = 键本身，singleton 类不参与塌缩）；
   * - 否则前缀档：messages 非数组 / JSON.stringify 抛错（循环引用等）→ null（不绑定，
   *   每请求现选）；合法 → `pfx:<sha256(前 prefixBytes 字节) 前 16 hex>`，带会话头时
   *   恒加盐子键 `pfx:<hash>:sess:<sha16(sid)>`（每会话独立绑定；盐子键存在性不随
   *   热类翻转）。
   * P3（安全卫生）：sid 一律 sha16 哈希——绑定表会随 pool.json 落盘/进 stats
   * 视图，原文 sid 是外部会话标识（不该外泄）；哈希稳定（同 sid 同键），
   * 绑定/随迁/对账语义不变。与 gateway.ts 身份键盐子键同域同宽（同一 sid 在
   * 两处派生同哈希）。
   */
  private computeKey(pool: PoolState, messages: unknown, sid: string): { key: string; classId: string } | null {
    const sidHash = sid !== '' ? createHash('sha256').update(sid, 'utf8').digest('hex').slice(0, 16) : '';
    if (pool.affinity === 'session-chain' && sidHash !== '') {
      const key = `sess:${sidHash}`;
      return { key, classId: key };
    }
    if (!Array.isArray(messages)) return null;
    let json: string;
    try {
      json = JSON.stringify(messages);
    } catch {
      return null; // 序列化失败 → 不绑定（§5.8.3）
    }
    const bytes = Buffer.from(json, 'utf8').subarray(0, pool.prefixBytes);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const base = `pfx:${hash}`;
    if (sidHash !== '') return { key: `${base}:sess:${sidHash}`, classId: base };
    return { key: base, classId: base };
  }

  // ---------- 类温度（有界负载滞回，§5.8.3） ----------

  /**
   * 重算类温度（每次路由都会调用；可单独驱动）。
   * share = 类在单成员上的最大绑定数；均值 = max(1, 池总绑定数 ÷ 池成员数)。
   * share > boundedLoad×均值 → hot；share ≤ 均值 → 解除；两者之间保持原态（滞回带）。
   */
  refreshHot(poolId?: string): void {
    for (const [pid, pool] of this.pools) {
      if (poolId !== undefined && pid !== poolId) continue;
      const mean = Math.max(1, pool.bindings.size / Math.max(1, pool.members.length));
      const perClassMember = new Map<string, Map<string, number>>();
      for (const [key, b] of pool.bindings) {
        const c = classOfKey(key);
        let pm = perClassMember.get(c);
        if (pm === undefined) {
          pm = new Map<string, number>();
          perClassMember.set(c, pm);
        }
        pm.set(b.member, (pm.get(b.member) ?? 0) + 1);
      }
      for (const [c, pm] of perClassMember) {
        let share = 0;
        for (const n of pm.values()) if (n > share) share = n;
        const cur = pool.hot.get(c) === true;
        let next = cur;
        if (share > pool.boundedLoad * mean) next = true;
        else if (share <= mean) next = false;
        pool.hot.set(c, next);
      }
      for (const c of [...pool.hot.keys()]) {
        if (!perClassMember.has(c)) pool.hot.delete(c); // 类已无绑定 → 温度状态一并清除
      }
    }
  }

  private isHot(poolId: string, classId: string): boolean {
    return this.pools.get(poolId)?.hot.get(classId) === true;
  }

  // ---------- 成员可用性与负载（θ / pow2 / 最空） ----------

  /** 可用成员（§5.8.3）：有注册记录、inRegistry 且熔断未开；无记录 = 不在注册表。 */
  private isMemberAvailable(memberId: string): boolean {
    const r = this.records.get(memberId);
    return r !== undefined && r.inRegistry && !r.breakerOpen;
  }

  /** 瞬时负载比（busy+queue)/sem；sem 缺失按 0/∞ 处理（只用于选「较空」，不做 θ 判定）。 */
  private memberLoadRatio(memberId: string): number {
    const r = this.records.get(memberId);
    if (r === undefined) return 0;
    const load = r.busy + r.queueLen;
    if (r.semCurrent > 0) return load / r.semCurrent;
    return load > 0 ? Number.POSITIVE_INFINITY : 0;
  }

  // ---------- 放置（§5.8.3 放置候选 / pow2 / 类哈希 / θ 改派） ----------

  /**
   * 池内放置：候选 = 可用成员，全不可用回退全表；hot 类或未绑定请求走 pow2
   * （随机取二选较空），常温类走类哈希 T；当选成员 busy+queue ≥ loadMargin ×
   * sem.current 时改派池内最空成员（类哈希初选与 pow2 当选者通用）。
   */
  private placeInPool(pool: PoolState, classId: string | null): string | null {
    const avail = pool.members.filter((m) => this.isMemberAvailable(m));
    const cands = avail.length > 0 ? avail : pool.members.slice(); // 全不可用回退全表
    if (cands.length === 0) return null;
    const hot = classId !== null && this.isHot(pool.id, classId);
    let elected = hot || classId === null ? this.pickPow2(cands) : this.pickClassHash(classId, cands);
    // θ 检查（对类哈希初选与 pow2 当选者通用；绑定命中不进本函数）
    const rec = this.records.get(elected);
    if (rec !== undefined && rec.semCurrent > 0 && rec.busy + rec.queueLen >= pool.loadMargin * rec.semCurrent) {
      let emptiest = elected;
      let emptiestRatio = this.memberLoadRatio(elected);
      for (const m of cands) {
        const r = this.memberLoadRatio(m);
        if (r < emptiestRatio) {
          emptiestRatio = r;
          emptiest = m;
        }
      }
      if (emptiest !== elected) elected = emptiest; // 改派池内最空成员（θ 改派不计数）
    }
    return elected;
  }

  /** power-of-two-choices：随机取二（相同则取相邻）选较空者。 */
  private pickPow2(cands: readonly string[]): string {
    const len = cands.length;
    if (len === 1) return cands[0] ?? '';
    const i = Math.floor(this.random() * len) % len;
    let j = Math.floor(this.random() * len) % len;
    if (j === i) j = (i + 1) % len;
    const a = cands[i] ?? '';
    const b = cands[j] ?? '';
    return this.memberLoadRatio(a) <= this.memberLoadRatio(b) ? a : b;
  }

  /** 类哈希 T：sha256(类 id) 首 4 字节大端 uint32 对候选数取模（确定性，无随机参与）。 */
  private pickClassHash(classId: string, cands: readonly string[]): string {
    const h = createHash('sha256').update(classId, 'utf8').digest();
    const idx = h.readUInt32BE(0) % cands.length;
    return cands[idx] ?? cands[0] ?? '';
  }

  private recordPlacement(poolId: string, member: string): void {
    const pool = this.pools.get(poolId);
    if (pool === undefined) return;
    pool.window.push(member);
    if (pool.window.length > WINDOW_CAP) pool.window.shift();
  }

  // ---------- 类型路由与主入口（§5.8.3 类型路由 / resolve 契约） ----------

  /**
   * 池解析优先级：x-agentos-pool 显式点名（合法才认）→ viaAlias 命中池表（路径
   * 寻址）→ 唯一池缺省（单池部署两参调用即得路由）→ null（多池未消歧，调用方
   * 回退 alias 寻址）。
   */
  private pickPool(headers: HeaderMap, viaAlias: string | undefined): PoolState | null {
    const hdr = getHeader(headers, POOL_HEADER);
    if (hdr !== '') {
      const p = this.pools.get(hdr.toLowerCase());
      if (p !== undefined) return p; // 非法头名就地忽略，继续走 alias
    }
    if (viaAlias !== undefined && viaAlias !== '') {
      const p = this.pools.get(viaAlias.toLowerCase());
      if (p !== undefined) return p;
    }
    if (this.pools.size === 1) {
      const only = this.pools.values().next();
      return only.done === true ? null : only.value;
    }
    return null;
  }

  /**
   * 主路由入口（池分支 resolve，先于去重/身份合成）：
   * 返回池 id、成员 id、绑定键与本请求的 CACHE_MIGRATE 事件。
   *
   * 单向不降级（§5.8.2 反馈升级的驻留语义）：名义池（头/alias 点名）为 little 且
   * 本键在其表内无绑定、而某 big 池已有同键绑定（applyEscalation 随迁而来）→
   * 直接驻留该 big 池路由，不回 little。
   */
  resolvePoolForRequest(headers: HeaderMap, messages: unknown, viaAlias?: string): PoolRouteDecision {
    const events: CacheMigrateEvent[] = [];
    const hs: HeaderMap = headers ?? {};
    const pool = this.pickPool(hs, viaAlias);
    if (pool === null || pool.members.length === 0) {
      return { poolId: pool === null ? null : pool.id, memberId: null, bindingKey: null, events };
    }
    this.refreshHot(pool.id); // §5.8.3：类温度评估在每次路由（不止放置时）
    const sid = getHeader(hs, SESSION_HEADER);
    const parsed = this.computeKey(pool, messages, sid);
    const k = parsed !== null ? parsed.key : null;
    const cls = parsed !== null ? parsed.classId : null;
    let target = pool;
    if (k !== null && !target.bindings.has(k)) {
      const adopted = this.adoptEscalated(target, k);
      if (adopted !== null) target = adopted;
    }

    let member: string | null = null;
    const bound = k !== null ? target.bindings.get(k) : undefined;
    if (bound !== undefined && this.isMemberAvailable(bound.member)) {
      member = bound.member; // 绑定命中：短路放置（吃热缓存）
      // v0.20.1 A-D1：θ 满载复查作用于绑定命中——§5.8.1「缓存命中最优 upstream
      // 但 load ≥ loadMargin × sem 时改派池内最空者」。此前 θ 只在放置路径
      // （placeInPool）复查，绑定成员被打满后同会话新请求只会排队至超时（503 族），
      // cacheMigrate 恒 0。改派 = 绑定随迁（sticky 迁到新成员，事件 why='theta-drift'）
      // ——不重写绑定会每次命中都反复改派（抖动）；全池同负载（最空者 = 命中者）
      // 不迁移、维持排队语义。
      const rec = this.records.get(member);
      if (rec !== undefined && rec.semCurrent > 0
        && rec.busy + rec.queueLen >= target.loadMargin * rec.semCurrent) {
        const cands = target.members.filter((m) => this.isMemberAvailable(m));
        let emptiest = member;
        let emptiestRatio = this.memberLoadRatio(member);
        for (const m of cands) {
          const r = this.memberLoadRatio(m);
          if (r < emptiestRatio) {
            emptiestRatio = r;
            emptiest = m;
          }
        }
        if (emptiest !== member) {
          events.push(this.emitMigrate(target.id, k ?? '', member, emptiest, 'theta-drift'));
          this.setBindingBounded(target, k ?? '', emptiest); // AG-18：随迁写入走上界
          this.schedulePersist();
          member = emptiest;
        }
      }
    } else {
      const failedFrom = bound !== undefined ? bound.member : null; // 绑定成员熔断/不在注册表
      member = this.placeInPool(target, cls);
      if (member !== null) {
        if (k !== null) {
          // 首次绑定 / failover 重绑：写表但**不计数**（§5.8.3 计数定版）
          this.setBindingBounded(target, k, member); // AG-18：绑定写入走有界上界
          this.schedulePersist();
        }
        if (failedFrom !== null) {
          events.push(this.emitMigrate(target.id, k ?? '', failedFrom, member, 'unbound-failover'));
        }
      }
    }

    if (member !== null) this.recordPlacement(target.id, member);
    if (sid !== '' && member !== null) {
      const prev = this.lastBySid.get(sid);
      if (prev !== undefined && prev !== member) {
        events.push(this.emitMigrate(target.id, k ?? '', prev, member, 'drift'));
      }
      this.trackSid(sid, member);
    }
    return { poolId: target.id, memberId: member, bindingKey: k, events };
  }

  /** 跨池采纳（单向不降级）：名义池须为 little，同键已绑定在某 big 池且成员可用。 */
  private adoptEscalated(nominal: PoolState, key: string): PoolState | null {
    if (this.poolClassOf(nominal) !== 'little') return null;
    for (const p of this.pools.values()) {
      if (p.id === nominal.id || this.poolClassOf(p) !== 'big') continue;
      const b = p.bindings.get(key);
      if (b !== undefined && this.isMemberAvailable(b.member)) return p;
    }
    return null;
  }

  /** 池类：显式声明优先；否则按成员记录一致类推导（混合/无记录 → null）。 */
  private poolClassOf(pool: PoolState): PoolMemberClass | null {
    if (pool.declaredClass === 'big' || pool.declaredClass === 'little') return pool.declaredClass;
    let big = 0;
    let little = 0;
    for (const m of pool.members) {
      const r = this.records.get(m);
      if (r === undefined) return null;
      if (r.class === 'big') big++;
      else little++;
    }
    if (big > 0 && little === 0) return 'big';
    if (little > 0 && big === 0) return 'little';
    return null;
  }

  // ---------- CACHE_MIGRATE 事件（§5.8.3 计数定版） ----------

  private emitMigrate(poolId: string, key: string, from: string, to: string, why: CacheMigrateWhy): CacheMigrateEvent {
    this.cacheMigrateTotal++;
    const ev: CacheMigrateEvent = {
      t: new Date(this.now()).toISOString(),
      pool: poolId,
      key8: key.slice(0, 8),
      from,
      to,
      why,
    };
    this.migrationRing.push(ev);
    if (this.migrationRing.length > MIGRATION_RING_CAP) this.migrationRing.shift();
    return ev;
  }

  /** 最近迁移事件环形缓冲快照（C10 CACHE_CHURN 消费面，≤32 条）。 */
  recentMigrations(): readonly CacheMigrateEvent[] {
    return this.migrationRing.slice();
  }

  private trackSid(sid: string, member: string): void {
    this.lastBySid.set(sid, member);
    if (this.lastBySid.size > SID_TRACK_CAP) {
      const oldest = this.lastBySid.keys().next();
      if (oldest.done !== true) this.lastBySid.delete(oldest.value);
    }
  }

  // ---------- 反馈升级（§5.8.2 / §5.8.3） ----------

  /**
   * 反馈升级纯谓词（四条件全满足才升级）：
   * ① attempt 为有限数字且 ≥ escalateAfterRetries（Gate1 失败尝试数，§5.13）；
   * ② 当前成员属 little 池（unknown/big 都不升——单向不降级）；
   * ③ 存在可用 big 池（bigAvailable，或用 pickEscalateTarget 非空判定）；
   * ④ 非 429 吸收语境（调用方契约：429 走吸收/透传通道、不计 attempt、不进本
   *    判定——§5.13「429 不走重试通道」；调用方只在 Gate1 final-error 处调用）。
   * 升级 = 换 big 成员重发 + prio 提 high + 绑定随迁（applyEscalation）+ 单向不降级。
   */
  decideEscalation(input: EscalateInput): EscalationDecision {
    if (!Number.isFinite(input.attempt) || input.attempt < this.escalateAfterRetries) {
      return { escalate: false, why: 'attempt-below-threshold' };
    }
    if (input.currentMemberClass !== 'little') {
      return { escalate: false, why: 'current-not-little' };
    }
    if (!input.bigAvailable) {
      return { escalate: false, why: 'no-big-available' };
    }
    return { escalate: true, why: 'little-exhausted-escalate-big', toClass: 'big', priorityAfter: 'high', oneWay: true };
  }

  /** 选取升级目标：按注册序找第一个存在可用成员的 big 池，取其中最空成员。 */
  pickEscalateTarget(fromPoolId: string): { poolId: string; memberId: string } | null {
    const from = fromPoolId.toLowerCase();
    for (const p of this.pools.values()) {
      if (p.id === from || this.poolClassOf(p) !== 'big') continue;
      let best: string | null = null;
      let bestRatio = Number.POSITIVE_INFINITY;
      for (const m of p.members) {
        if (!this.isMemberAvailable(m)) continue;
        const r = this.memberLoadRatio(m);
        if (r < bestRatio) {
          bestRatio = r;
          best = m;
        }
      }
      if (best !== null) return { poolId: p.id, memberId: best };
    }
    return null;
  }

  /**
   * 应用升级：绑定随迁（key 从 fromPool 删除、写入 toPool 的 toMember）+ 计
   * escalate 迁移事件（pool 字段记 toPool——绑定现驻留处）。key 为 null（未绑定
   * 请求被升级）时只计事件不迁绑定。参数非法（池不存在 / toMember 不在 toPool）
   * 返回 null 不产生事件。
   */
  applyEscalation(args: {
    key: string | null;
    fromPool: string;
    fromMember: string;
    toPool: string;
    toMember: string;
  }): CacheMigrateEvent | null {
    const to = this.pools.get(args.toPool.toLowerCase());
    if (to === undefined || !to.members.includes(args.toMember.toLowerCase())) return null;
    const k = args.key;
    if (k !== null) {
      const from = this.pools.get(args.fromPool.toLowerCase());
      from?.bindings.delete(k);
      this.setBindingBounded(to, k, args.toMember.toLowerCase()); // AG-18：随迁写入走上界
      this.schedulePersist();
    }
    return this.emitMigrate(to.id, k ?? '', args.fromMember, args.toMember, 'escalate');
  }

  // ---------- work-steal（§5.8.2 借用语义 / §5.8.3 谓词定版） ----------

  /**
   * work-steal 纯谓词（六守卫依次判定，全部满足才 allowed）：
   * ① priority === 'batch'（x-agentos-priority）；② qualityTolerant（头 '1'）；
   * ③ 所属池 class='little'；④ 池总队长 ≥ 池总 sem（拥堵证据）；
   * ⑤ 某 big 池全员队列空且存在 busy<sem 成员（真空闲，防挤占 big 准入）；
   * ⑥ 该 big 池借用并发 < max(1, floor(workStealMaxShare × C_big))。
   * 本方法不改任何状态；额度经 acquireBorrow/releaseBorrow 记账（借用一次性、
   * 离场还额度）；不写绑定、不计迁移——真实改派是调用方的事。
   */
  canSteal(input: StealInput): StealVerdict {
    const deny = (why: string): StealVerdict => ({
      allowed: false,
      why,
      bigPoolId: null,
      targetMemberId: null,
      borrowLimit: 0,
      borrowed: 0,
    });
    const pool = this.pools.get(input.poolId.toLowerCase());
    if (pool === undefined) return deny('pool-unknown');
    if (input.priority !== 'batch') return deny('priority-not-batch');
    if (input.qualityTolerant !== true) return deny('not-quality-tolerant');
    if (this.poolClassOf(pool) !== 'little') return deny('pool-not-little');
    let totalQueue = 0;
    let totalSem = 0;
    for (const m of pool.members) {
      const r = this.records.get(m);
      if (r === undefined) continue;
      totalQueue += r.queueLen;
      totalSem += r.semCurrent;
    }
    if (totalQueue < totalSem) return deny('little-not-congested');
    let lastQuota: StealVerdict | null = null;
    for (const p of this.pools.values()) {
      if (p.id === pool.id || this.poolClassOf(p) !== 'big') continue;
      let allQueuesEmpty = true;
      let target: string | null = null;
      let bestSpare = 0;
      for (const m of p.members) {
        const r = this.records.get(m);
        if (r === undefined) {
          allQueuesEmpty = false;
          break;
        }
        if (r.queueLen !== 0) {
          allQueuesEmpty = false;
          break;
        }
        const spare = r.semCurrent - r.busy;
        if (spare > 0 && (target === null || spare > bestSpare)) {
          bestSpare = spare;
          target = m;
        }
      }
      if (!allQueuesEmpty || target === null) continue; // 找下一个 big 池
      const limit = this.borrowLimitFor(p);
      const borrowed = this.borrows.get(p.id) ?? 0;
      if (borrowed >= limit) {
        lastQuota = {
          allowed: false,
          why: 'borrow-quota-exhausted',
          bigPoolId: p.id,
          targetMemberId: target,
          borrowLimit: limit,
          borrowed,
        };
        continue; // 该池额度用尽 → 试下一个 big 池
      }
      return { allowed: true, why: 'steal-ok', bigPoolId: p.id, targetMemberId: target, borrowLimit: limit, borrowed };
    }
    return lastQuota ?? deny('no-idle-big');
  }

  /** 借用并发上限：max(1, floor(workStealMaxShare × C_big))，C_big = big 池成员 sem 之和。 */
  private borrowLimitFor(pool: PoolState): number {
    let cBig = 0;
    for (const m of pool.members) {
      const r = this.records.get(m);
      if (r !== undefined) cBig += r.semCurrent;
    }
    return Math.max(1, Math.floor(this.workStealMaxShare * cBig));
  }

  /** 占用一个借用额度（true = 成功；额度尽/池未知 → false）。 */
  acquireBorrow(bigPoolId: string): boolean {
    const pid = bigPoolId.toLowerCase();
    const p = this.pools.get(pid);
    if (p === undefined) return false;
    const limit = this.borrowLimitFor(p);
    const cur = this.borrows.get(pid) ?? 0;
    if (cur >= limit) return false;
    this.borrows.set(pid, cur + 1);
    return true;
  }

  /** 归还借用额度（离场即还；重复/超额归还夹到 0）。 */
  releaseBorrow(bigPoolId: string): void {
    const pid = bigPoolId.toLowerCase();
    const cur = this.borrows.get(pid) ?? 0;
    if (cur <= 1) this.borrows.delete(pid);
    else this.borrows.set(pid, cur - 1);
  }

  // ---------- 人工改绑（§5.8.1 解绑条件 b：人工改配置；不计迁移） ----------

  /** 直改绑定（成员须在该池）；返回 false = 池/成员非法。 */
  setBinding(poolId: string, key: string, memberId: string): boolean {
    const pool = this.pools.get(poolId.toLowerCase());
    const m = memberId.toLowerCase();
    if (pool === undefined || !pool.members.includes(m)) return false;
    this.setBindingBounded(pool, key, m); // AG-18：人工改绑同走上界
    this.schedulePersist();
    return true;
  }

  /** 解绑（人工改配置）；返回是否存在该键。 */
  dropBinding(poolId: string, key: string): boolean {
    const pool = this.pools.get(poolId.toLowerCase());
    if (pool === undefined) return false;
    const existed = pool.bindings.delete(key);
    if (existed) this.schedulePersist();
    return existed;
  }

  // ---------- stats 视图（§5.8.3 stats 定版形状） ----------

  /** /scheduler/stats 顶层 affinity 键；cacheMigrate 恒为数字（E6 探测读它）。 */
  affinityView(): AffinityView {
    const pools: Record<string, PoolAffinityView> = {};
    for (const [pid, pool] of this.pools) {
      const boundBy = new Map<string, number>();
      for (const b of pool.bindings.values()) {
        boundBy.set(b.member, (boundBy.get(b.member) ?? 0) + 1);
      }
      const winBy = new Map<string, number>();
      for (const m of pool.window) winBy.set(m, (winBy.get(m) ?? 0) + 1);
      const winLen = pool.window.length;
      const members: Record<string, { bound: number; windowShare: number }> = {};
      for (const m of pool.members) {
        members[m] = {
          bound: boundBy.get(m) ?? 0,
          windowShare: winLen === 0 ? 0 : (winBy.get(m) ?? 0) / winLen,
        };
      }
      const hotClasses: string[] = [];
      for (const [c, h] of pool.hot) if (h) hotClasses.push(c);
      hotClasses.sort();
      pools[pid] = {
        mode: pool.affinity,
        bindings: pool.bindings.size,
        hotClasses,
        members,
        borrowed: this.borrows.get(pid) ?? 0,
        borrowLimit: this.borrowLimitFor(pool),
      };
    }
    return { cacheMigrate: this.cacheMigrateTotal, pools };
  }

  // ---------- 持久化（§5.8.3：debounce 落盘 / boot 加载 / 绝不拒启；§14 pools.<id>.persistPath 三形态） ----------

  private persistPoolId(): string | null {
    const p = this.persist;
    if (p === null) return null;
    if (p.poolId !== undefined) {
      const id = p.poolId.toLowerCase();
      return this.pools.has(id) ? id : null;
    }
    if (this.pools.size === 1) {
      const only = this.pools.keys().next();
      return only.done === true ? null : only.value;
    }
    return null;
  }

  private warnNoPersistTarget(): void {
    if (this.persistDisabledWarned) return;
    this.persistDisabledWarned = true;
    this.warn('pool: persist configured but target pool unresolved (multi-pool manager needs persist.poolId) — persistence disabled');
  }

  /**
   * 单池绑定表 → 注记定版 JSON（§5.8.3）：行字段 {k, member, t}；withPoolField=true
   * 时行内追加 pool（legacy 形态 ② 的多池共享文件防互踩）；perPool 形态 ③ 恒 false
   * ——每个文件本就是单池文件，与注记定版格式逐字节一致。pool undefined → 空行表。
   */
  private serializePoolRows(pool: PoolState | undefined, withPoolField: boolean): string {
    const rows: Record<string, unknown>[] = [];
    if (pool !== undefined) {
      for (const [k, b] of pool.bindings) {
        rows.push(withPoolField ? { k, member: b.member, t: b.t, pool: pool.id } : { k, member: b.member, t: b.t });
      }
    }
    return JSON.stringify({ version: PERSIST_VERSION, bindings: rows });
  }

  /** 序列化（legacy 形态 ①②）：单池 = 注记定版格式逐字段；多池行内追加 pool。 */
  private serializePersist(): string {
    const pid = this.persistPoolId();
    const pool = pid !== null ? this.pools.get(pid) : undefined;
    return this.serializePoolRows(pool, this.pools.size > 1);
  }

  private schedulePersist(): void {
    const p = this.persist;
    if (p === null) return;
    if (this.persistTimer !== undefined) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(
      () => {
        this.persistTimer = undefined;
        void this.flush();
      },
      p.debounceMs ?? DEFAULT_DEBOUNCE_MS,
    );
    this.persistTimer.unref?.();
  }

  /** 立即落盘一次（dispose / 测试用）；串行化写、失败仅告警不抛。 */
  async flush(): Promise<void> {
    const p = this.persist;
    if (p === null) return;
    if (this.perPoolPaths.size > 0) {
      // 形态 ③（§14 perPool）：一次 flush 合并落盘全部脏池文件
      const run = this.writeChain.then(() => this.doWritePerPool());
      this.writeChain = run.then(() => undefined, () => undefined);
      await run;
      return;
    }
    const pid = this.persistPoolId();
    if (pid === null || !this.pools.has(pid) || p.path === undefined) {
      this.warnNoPersistTarget();
      return;
    }
    const run = this.writeChain.then(() => this.doWrite());
    this.writeChain = run.then(() => undefined, () => undefined);
    await run;
  }

  private async doWrite(): Promise<void> {
    const p = this.persist;
    if (p === null || p.path === undefined) return;
    const io = p.io ?? defaultPersistIo;
    try {
      await this.atomicWrite(io, p.path, this.serializePersist());
    } catch (e) {
      this.warn(`pool: persist write failed (bindings kept in memory): ${errText(e)}`);
    }
  }

  /**
   * v0.7.0 起 tmp+rename 原子写（与 budget 台账/console shells.json 同款——防
   * 半截文件被下次 boot 读成损坏空表）；注入 io 未提供 rename 时退回直写（旧
   * fake io 兼容，行为不破）。
   */
  private async atomicWrite(io: PoolPersistIo, path: string, data: string): Promise<void> {
    if (typeof io.rename === 'function') {
      const tmp = `${path}.tmp`;
      await io.writeFile(tmp, data);
      await io.rename(tmp, path);
      return;
    }
    await io.writeFile(path, data);
  }

  /**
   * perPool 落盘（§14 perPool 形态）：逐池序列化，内容与上次成功落盘相同（未脏）
   * 跳过——哪个池的绑定变脏写哪个池的文件；单池写失败只告警该池（带池 id）、
   * 不连坐他池，绑定保留在内存。
   */
  private async doWritePerPool(): Promise<void> {
    const p = this.persist;
    if (p === null) return;
    const io = p.io ?? defaultPersistIo;
    for (const [pid, path] of this.perPoolPaths) {
      const pool = this.pools.get(pid);
      if (pool === undefined) continue; // 构造期已过滤，防御性跳过
      const json = this.serializePoolRows(pool, false);
      if (this.lastWrittenPerPool.get(pid) === json) continue; // 未脏不写
      try {
        await this.atomicWrite(io, path, json);
        this.lastWrittenPerPool.set(pid, json);
      } catch (e) {
        this.warn(`pool[${pid}]: persist write failed (bindings kept in memory): ${errText(e)}`);
      }
    }
  }

  /**
   * boot 加载绑定表（构造后调用一次）：丢弃未知成员行；损坏 / 版本不匹配 →
   * 丢全部以空表启动（告警钩子留痕）；文件不存在按首次启动静默处理；
   * **绝不抛错拒启**（§5.8.3）。perPool 形态（§14）逐池读各自文件，上述降级
   * 只作用于该池（告警带池 id），他池不受影响。
   */
  async load(): Promise<void> {
    const p = this.persist;
    if (p === null) return;
    if (this.perPoolPaths.size > 0) {
      await this.loadPerPool();
      return;
    }
    const pid = this.persistPoolId();
    if (pid === null || !this.pools.has(pid) || p.path === undefined) {
      this.warnNoPersistTarget();
      return;
    }
    const io = p.io ?? defaultPersistIo;
    let raw: string;
    try {
      raw = await io.readFile(p.path);
    } catch (e) {
      if (!isErrno(e, 'ENOENT')) {
        this.warn(`pool: persist read failed, starting empty: ${errText(e)}`);
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      this.warn(`pool: persist file corrupt, starting with empty binding table: ${errText(e)}`);
      return;
    }
    const obj = typeof parsed === 'object' && parsed !== null ? (parsed as { version?: unknown; bindings?: unknown }) : null;
    if (obj === null || obj.version !== PERSIST_VERSION || !Array.isArray(obj.bindings)) {
      this.warn('pool: persist file version or shape mismatch, starting with empty binding table');
      return;
    }
    let droppedUnknown = 0;
    let droppedMalformed = 0;
    for (const row of obj.bindings) {
      if (typeof row !== 'object' || row === null) {
        droppedMalformed++;
        continue;
      }
      const k = (row as { k?: unknown }).k;
      const m = (row as { member?: unknown }).member;
      const rp = (row as { pool?: unknown }).pool;
      const t = (row as { t?: unknown }).t;
      if (typeof k !== 'string' || k === '' || typeof m !== 'string' || m === '') {
        droppedMalformed++;
        continue;
      }
      const targetId = typeof rp === 'string' ? rp : pid;
      const pool = this.pools.get(targetId);
      if (pool === undefined || !pool.members.includes(m)) {
        droppedUnknown++; // boot 加载丢弃未知成员行（§5.8.3）
        continue;
      }
      pool.bindings.set(k, { member: m, t: typeof t === 'number' ? t : this.now() });
    }
    if (droppedUnknown > 0 || droppedMalformed > 0) {
      this.warn(`pool: persist load dropped ${droppedUnknown} unknown-member and ${droppedMalformed} malformed rows from ${p.path}`);
    }
  }

  /** perPool 加载（§14 perPool 形态）：逐池读各自文件，文件缺失 = 该池空表（不告警）。 */
  private async loadPerPool(): Promise<void> {
    const p = this.persist;
    if (p === null) return;
    const io = p.io ?? defaultPersistIo;
    for (const [pid, path] of this.perPoolPaths) {
      let raw: string;
      try {
        raw = await io.readFile(path);
      } catch (e) {
        if (!isErrno(e, 'ENOENT')) {
          this.warn(`pool[${pid}]: persist read failed, starting empty: ${errText(e)}`);
        }
        continue; // 文件缺失 = 该池空表（首启静默，§5.8.3）
      }
      this.ingestPerPoolFile(pid, raw, path);
    }
  }

  /**
   * perPool 单文件落表（§14 perPool 形态）：文件归属池权威——损坏/版本不符只丢
   * 该池（onWarn 带池 id，§14「只丢该池」隔离语义）；行内 pool 字段与本文件归属
   * 池不符 → 按未知行丢弃（他池行误入此文件，防互踩错挂）；未知成员行丢弃
   * （§5.8.3）。绝不抛错。
   */
  private ingestPerPoolFile(pid: string, raw: string, label: string): void {
    const pool = this.pools.get(pid);
    if (pool === undefined) return; // 构造期已过滤，防御性跳过
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      this.warn(`pool[${pid}]: persist file corrupt, starting with empty binding table: ${errText(e)}`);
      return;
    }
    const obj = typeof parsed === 'object' && parsed !== null ? (parsed as { version?: unknown; bindings?: unknown }) : null;
    if (obj === null || obj.version !== PERSIST_VERSION || !Array.isArray(obj.bindings)) {
      this.warn(`pool[${pid}]: persist file version or shape mismatch, starting with empty binding table`);
      return;
    }
    let droppedUnknown = 0;
    let droppedMalformed = 0;
    for (const row of obj.bindings) {
      if (typeof row !== 'object' || row === null) {
        droppedMalformed++;
        continue;
      }
      const k = (row as { k?: unknown }).k;
      const m = (row as { member?: unknown }).member;
      const rp = (row as { pool?: unknown }).pool;
      const t = (row as { t?: unknown }).t;
      if (typeof k !== 'string' || k === '' || typeof m !== 'string' || m === '') {
        droppedMalformed++;
        continue;
      }
      if (typeof rp === 'string' && rp.toLowerCase() !== pid) {
        droppedUnknown++; // 他池行误入此文件 → 防互踩错挂，丢弃
        continue;
      }
      if (!pool.members.includes(m)) {
        droppedUnknown++; // boot 加载丢弃未知成员行（§5.8.3）
        continue;
      }
      pool.bindings.set(k, { member: m, t: typeof t === 'number' ? t : this.now() });
    }
    if (droppedUnknown > 0 || droppedMalformed > 0) {
      this.warn(`pool[${pid}]: persist load dropped ${droppedUnknown} unknown-member and ${droppedMalformed} malformed rows from ${label}`);
    }
  }

  /** 终态：停 debounce 定时器并冲刷残留（网关 drain 时调用）。 */
  async dispose(): Promise<void> {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    await this.flush();
  }
}
