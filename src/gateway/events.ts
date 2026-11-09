/**
 * gateway/events.ts — 网关进程内类型化事件流（契约：docs/telemetry-notes.md §2）
 *
 * 边界声明：这是**网关进程内**的轻量类型化 emitter，不是 P8 的宿主总线
 * `agentos.events`（src/governance/events.ts，独立模块——v0.20.7 结构批前为 src/events.ts）。P8 落地后由桥接器订阅本事件流
 * 转发进宿主总线；GatewayEventMap 的载荷形状即桥接契约，保持稳定（只增不改）。
 *
 * 纪律（telemetry-notes §2.2）：
 *  - 同步分发；订阅方异常逐个隔离（一个订阅者抛错不影响其余订阅者，也不反噬发布方）；
 *  - 载荷只含哈希身份键 / upstream id / 数字——**永不携带** API key、Authorization
 *    头、提示词与补全内容（§14.2）。
 *
 * 事件清单（§2.2）：
 *  - usage        每 ok 请求恰一条（scheduler _leaveEvent）
 *  - admission    enter/_timeout/_leaveEvent：queued/admitted/timeout/backpressure/left
 *  - status429    absorb429 三态（absorbed/parked/passthrough；parked 自 v0.9.0 真实上报）
 *  - circuit      熔断三态迁移
 *  - dedup        去重窗口合并（§29.4-14；类型先于生产者定版）
 *  - cache        CacheTelemetry：observe / alert（CACHE_DROP_ALERT）
 *  - cache_migrate 池亲和绑定变更（P2.5 池路由生产；疏散不计入）
 *  - cache_churn  同池迁移超阈（CacheTelemetry 滑窗去抖）
 */
import type { CanonicalUsage, UsageVendor } from './usage-adapter.js'

/** 身份档位（identityOf 键前缀：ext:/hdr:/pfx:/rt:，§5.3）。 */
export type IdentityMode = 'ext' | 'hdr' | 'pfx' | 'rt'

/** usage 事件载荷（每 ok 请求恰一条）。 */
export interface UsageEventPayload {
  id: string
  upstream: string
  identityKey: string
  identityMode: IdentityMode
  stream: boolean
  /** canonical 归一 usage；usagePresent=false 时为 null。 */
  usage: CanonicalUsage | null
  /** 上游是否交付了可识别 usage（§5.11-3：不可识别计 false，可告警不崩溃）。 */
  usagePresent: boolean
  vendor: UsageVendor
  ttftMs: number | null
  /** mock 旁路头 x-sim-cache（C10 数据源之二；真实上游恒 null）。 */
  simCache: 'HIT' | 'MISS' | null
}

export type AdmissionAction = 'queued' | 'admitted' | 'timeout' | 'backpressure' | 'left'

/** admission 事件载荷（到达/准入/超时/背压/离场全链路，B3 记账 + P5 红灯触发源）。 */
export interface AdmissionEventPayload {
  id: string
  upstream: string
  action: AdmissionAction
  identityKey: string
  identityMode: IdentityMode
  /** admitted 时：排队耗时 ms。 */
  queuedMs?: number
  /** timeout 时的结构化错误码（QUEUE_TIMEOUT / ADMISSION_TIMEOUT）。 */
  code?: string
  /**
   * 可选扩展字段（v0.21.1 红灯行键 join）：会话盐头原文（x-agentos-session /
   * x-deepseek-harness-session-id，sessionSaltOf 口径）。仅 timeout / backpressure
   * 两条红灯判据载荷携带；壳层据此构造面板行键 `sess:<sid>`（面板行键本就以
   * 原文会话 id 为键——可见面同域，不新增暴露面）。网关审计行 / stats 仍只带
   * 哈希 identityKey（§14.2 卫生不变）。头缺席（pi-ai 直连等）= 键缺席，红灯
   * 桥无行键可归属（诚实降级，不误挂）。
   */
  sessionKey?: string
  /** left 时的离场结果摘要（ReleaseOutcome / key-exhausted 等）。 */
  outcome?: string
}

/** status429 事件载荷（三态：absorbed=网关吸收重试，passthrough=透传给客户端）。 */
export interface Status429EventPayload {
  id: string
  upstream: string
  /**
   * 三态（§19/§5.12 Retry-After 协调，v0.9.0 契约桩扩展）：
   * absorbed = 吸收预算内（≤absorb429Max）立即重排队；parked = 预算耗尽但重入队后
   * 水位 < queueFullRatio → 挂 notBefore 冷却门重排队（retryAfterMs = 上游头钳制
   * [500ms,30s]，§5.12/§19「首选排队消化」）；passthrough = 预算耗尽且水位 ≥
   * queueFullRatio → 透传 429 给客户端（surfaced Retry-After ≥ 熔断剩余冷却）。
   */
  action: 'absorbed' | 'parked' | 'passthrough'
  /** 已分类域（classify429；absorbed 未分类时为 'unclassified'）。 */
  domain?: string
  attempt: number
  retryAfterMs: number | null
  /**
   * 可选扩展字段（P2b 遥测批次新增，原契约无此字段——B3 台账 per-identity 的
   * absorbed429/passthrough429 归属所需；缺席 = 无法归属身份，台账跳过记账）。
   */
  identityKey?: string
  /** 可选扩展字段（同上；缺省时台账按键前缀推导档位）。 */
  identityMode?: IdentityMode
}

/** circuit 事件载荷（熔断三态迁移，trace 尾 why）。 */
export interface CircuitEventPayload {
  upstream: string
  from: string
  to: string
  why: string
}

/** dedup 事件载荷（§29.4-14 去重窗口；类型先于生产者定版）。 */
export interface DedupEventPayload {
  fingerprint: string
  /** 本次合并进 leader 的重复请求数（1 = 首个被合并者）。 */
  merged: number
}

export type CacheEventPayload =
  | {
      kind: 'observe'
      upstream: string
      /** 数据源：'usage'（cacheRead 字段）| 'header'（x-sim-cache 头）。 */
      source: 'usage' | 'header'
      hit: boolean
      cachedTokens: number | null
      promptTokens: number | null
      identityMode: IdentityMode
    }
  | {
      kind: 'alert'
      upstream: string
      dropRatio: number
      baselineRate: number
      recentRate: number
      samples: number
      detail: string
    }

/** cache_migrate 事件载荷（P2.5 池路由生产；计数口径 = 亲和绑定变更）。 */
export interface CacheMigrateEventPayload {
  t: number
  pool: string
  /** 绑定键前 8 位（§14.2 卫生）。 */
  key8: string
  from: string
  to: string
  /** unbound-failover / drift / escalate。 */
  why: string
}

/** cache_churn 事件载荷（滑窗同池迁移超阈，上升沿去抖）。 */
export interface CacheChurnEventPayload {
  pool: string
  windowCount: number
  threshold: number
  windowMs: number
  count: number
  detail: string
}

/** 事件类型映射（桥接契约，只增不改）。 */
export interface GatewayEventMap {
  usage: UsageEventPayload
  admission: AdmissionEventPayload
  status429: Status429EventPayload
  circuit: CircuitEventPayload
  dedup: DedupEventPayload
  cache: CacheEventPayload
  cache_migrate: CacheMigrateEventPayload
  cache_churn: CacheChurnEventPayload
}

export type GatewayEventType = keyof GatewayEventMap

/**
 * 进程内类型化事件流。
 * - on() 返回退订函数（幂等安全）；
 * - emit() 同步逐个通知，单订阅者抛错被隔离并继续其余订阅者；
 * - 每事件类型独立订阅集合；同一 (type, fn) 重复订阅只登记一次。
 */
export class GatewayEvents {
  private readonly subs = new Map<GatewayEventType, Set<(p: never) => void>>()

  on<K extends GatewayEventType>(type: K, fn: (payload: GatewayEventMap[K]) => void): () => void {
    let set = this.subs.get(type)
    if (!set) {
      set = new Set()
      this.subs.set(type, set)
    }
    set.add(fn as (p: never) => void)
    return () => {
      set?.delete(fn as (p: never) => void)
    }
  }

  emit<K extends GatewayEventType>(type: K, payload: GatewayEventMap[K]): void {
    const set = this.subs.get(type)
    if (!set || set.size === 0) return
    for (const fn of set) {
      try {
        ;(fn as (p: GatewayEventMap[K]) => void)(payload)
      } catch {
        /* 订阅方异常隔离：吞掉，不反噬发布方、不影响其余订阅者（§2.2） */
      }
    }
  }

  /** 订阅者数（可观测面，测试用）。 */
  listenerCount(type: GatewayEventType): number {
    return this.subs.get(type)?.size ?? 0
  }
}
