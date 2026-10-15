/**
 * gateway/shadow-report.ts — E15 影子期工具链（§27-E15 行 / §29.1-A2 / §14 回写目标键）
 *
 * 审计定位：ShadowTelemetry.profile() 已产出 JSON 可序列化剖面，但「判据回答 /
 * 落盘 / 回写建议 / 聚合」四件全缺——本模块补齐，全部纯函数 + 一个周期落盘启动器。
 *
 * 四件套：
 *  ① judgeShadowSampleSize：样本量判据器。E15 判据原文（§27）＝「≥200 个有效请求
 *     样本且含 ≥20 个 fan-out ≥4 的并发高峰窗口——不足则延长采集」。剖面映射定案：
 *     - 有效样本 = prefixCollapse.samples（§9.1-② 到达口径：queued+backpressure 都算；
 *       滚动 256 窗只进不出 ⇒ 该值 = 进程启动以来累计到达数的下界，饱和于 256 ≥ 200，
 *       判据可达；重启清零由 dump 序列的 timestamps 段补证）；
 *     - fan-out≥4 高峰窗 = 直方 '5-9' + '10+' 两桶之和。桶语义定案（读 shadow-telemetry.ts
 *       实装）：直方值 = 「当前 5s 滑动窗内到达数落该桶的 identityKey 数」，桶界
 *       1 / 2-4 / 5-9 / 10+ 把 2、3、4 混在 '2-4' ——「恰 ≥4」在直方上不可拆分；
 *       取 ≥5（'5-9'+'10+'）为保守可实现读法：被计窗必然 fan-out≥4，**永不虚报**；
 *       精确 ≥4 需遥测加桶，E15 不改采集面（纪律：零新增 emit）。
 *  ② suggestConfigTuning：§14 回写建议生成器（baseConcurrency / burst / L_target）。
 *     **只生成建议，绝不回写配置**——无任何 io、无 admin 调用。
 *  ③ summarizeShadowBaseline：流式占比 + 429 基线聚合（usage 事件 stream 布尔；
 *     status429 三态计数——现行 events.ts 契约仅 absorbed/passthrough 两态，parked
 *     为 p2b-notes 三态语义的预留计数位：ndjson 重放 / 未来契约扩展时生效，现行恒 0）。
 *  ④ startShadowProfileDumping：周期快照落盘（logDir/shadow-profile.json，
 *     temp+rename 原子写，同 budget/pool 台账先例；含 ts/timestamps/profile 快照/
 *     judge 结果；失败 fail-open 只 stderr 告警）。gateway.ts 仅 shadow 态挂载。
 *
 * 纪律：零运行时依赖（只 import type + node: 内置）；fs/时钟全注入（可测性，
 * 同 budget.ts BudgetPersistIo 先例）；纯函数不触碰模块级状态；绝不修改输入剖面。
 */
import { mkdirSync as fsMkdirSync, renameSync as fsRenameSync, writeFileSync as fsWriteFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GatewayEventMap, GatewayEventType, Status429EventPayload, UsageEventPayload } from './events.js'
import type { ShadowProfile, ShadowTelemetry } from './shadow-telemetry.js'

// ---------- ① 样本量判据器 ----------

/** 判据阈值（缺省 = §27-E15 判据原文：≥200 有效样本 + ≥20 个高峰窗）。 */
export interface ShadowJudgeThresholds {
  /** 有效样本下界（缺省 200）。 */
  minValidSamples?: number
  /** fan-out≥4 高峰窗下界（缺省 20）。 */
  minFanout4Windows?: number
}

/** 判据结果（人读 detail 中文；JSON 可序列化，随 dump 落盘）。 */
export interface ShadowSampleJudgement {
  /** 有效样本数（= prefixCollapse.samples，到达口径滚动窗、饱和 256）。 */
  validSamples: number
  /** fan-out≥4 高峰窗数（= 直方 '5-9'+'10+' 之和，5s 滑窗点值）。 */
  fanout4Windows: number
  /** 双判据同时达标。 */
  pass: boolean
  /** 人读中文明细（含两判据数值与缺口指认）。 */
  detail: string
}

/** 判据缺省阈值（§27-E15 判据原文数值单一事实源）。 */
export const SHADOW_JUDGE_DEFAULTS = { minValidSamples: 200, minFanout4Windows: 20 } as const

/**
 * 样本量判据器：剖面 → E15 采集是否足够的回答。纯函数，阈值可注入。
 * 边界语义：恰 200 / 恰 20 即算达标（≥ 语义）。
 */
export function judgeShadowSampleSize(
  profile: ShadowProfile,
  thresholds?: ShadowJudgeThresholds,
): ShadowSampleJudgement {
  const minSamples = pickThreshold(thresholds?.minValidSamples, SHADOW_JUDGE_DEFAULTS.minValidSamples)
  const minFanout = pickThreshold(thresholds?.minFanout4Windows, SHADOW_JUDGE_DEFAULTS.minFanout4Windows)
  const validSamples = profile.prefixCollapse.samples
  const fanout4Windows = profile.fanout.histogram['5-9'] + profile.fanout.histogram['10+']
  const pass = validSamples >= minSamples && fanout4Windows >= minFanout
  const missing: string[] = []
  if (validSamples < minSamples) missing.push(`缺有效样本（${validSamples}<${minSamples}）`)
  if (fanout4Windows < minFanout) missing.push(`缺高峰窗（${fanout4Windows}<${minFanout}）`)
  const detail =
    `有效样本 ${validSamples}/${minSamples}（塌缩率滚动窗到达口径，进程启动累计下界、饱和 256）；` +
    `fan-out≥4 高峰窗 ${fanout4Windows}/${minFanout}` +
    `（直方 '5-9'=${profile.fanout.histogram['5-9']} + '10+'=${profile.fanout.histogram['10+']}，` +
    `5s 滑动窗点值；'2-4' 桶含 2/3 无法拆分，以 ≥5 保守实现「≥4」）` +
    (pass ? ' → 判据达标' : ` → 未达标：${missing.join('、')}`)
  return { validSamples, fanout4Windows, pass, detail }
}

/** 阈值兜底：缺省/非有限/负值 → 缺省值（0 合法——恒达标语义）。 */
function pickThreshold(v: number | undefined, dflt: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : dflt
}

// ---------- ② §14 回写建议生成器 ----------

/** §14 回写建议（只建议不回写；rationale 每条中文一句话给出数据出处）。 */
export interface ConfigTuningSuggestion {
  /** §14 baseConcurrency 建议（并发轨迹 p90 上取整，下限 1）。 */
  baseConcurrency: number
  /** §14 rpmBurst 建议（高峰 fan-out 桶代表值，恒 ≥ baseConcurrency——§5.6 派生=C 兜底）。 */
  burst: number
  /** §14 aimd.latencyTargetMs 建议（剖面无 TTFT 面 → 维持 M9 定版 350）。 */
  latencyTargetMs: number
  /** 建议依据（中文，逐键一条，含数据出处）。 */
  rationale: string[]
}

/** M9 定版 L_target（DESIGN §14：2026-10-10 DeepSeek median=338 → 350；E15 再校准）。 */
const M9_LATENCY_TARGET_MS = 350
/** §14 现行默认 baseConcurrency（轨迹无样本时的回退值）。 */
const DEFAULT_BASE_CONCURRENCY = 4
/** 轨迹分位（p90：覆盖九成时段不排队；极端峰值交给 burst）。 */
const TRAJECTORY_QUANTILE = 0.9
/** fan-out 桶 → 代表值（最高非空桶的桶界上界；'10+' 记 10 = 「至少 10」）。 */
const BUCKET_REPRESENTATIVE = { '1': 1, '2-4': 4, '5-9': 9, '10+': 10 } as const
type BucketName = keyof typeof BUCKET_REPRESENTATIVE
const BUCKET_ORDER: readonly BucketName[] = ['1', '2-4', '5-9', '10+']

/**
 * 建议生成器：剖面 → §14 三键建议。纯函数（不读时钟、不触碰 io、不改输入）。
 * 无样本回退：轨迹全零/空 → baseConcurrency 回退 §14 默认 4；直方无活跃窗 →
 * burst 回退派生默认 = baseConcurrency（§5.6 burst=C）；L_target 恒维持 350
 * （ShadowTelemetry 不采集 TTFT/服务时长——校准数据走 usage 事件面，见
 * summarizeShadowBaseline 的 ttft 段）。
 */
export function suggestConfigTuning(profile: ShadowProfile): ConfigTuningSuggestion {
  const rationale: string[] = []
  const h = profile.fanout.histogram

  // baseConcurrency ← 并发轨迹在途曲线 p90（上取整，下限 1）。
  const raw = profile.trajectory.values.filter((v) => typeof v === 'number' && Number.isFinite(v))
  const sorted = [...raw].sort((a, b) => a - b)
  const max = sorted.length > 0 ? (sorted[sorted.length - 1] ?? 0) : 0
  let baseConcurrency: number
  if (max <= 0) {
    baseConcurrency = DEFAULT_BASE_CONCURRENCY
    rationale.push(
      `baseConcurrency=${baseConcurrency}：并发轨迹无正样本（${sorted.length} 点、max=${max}，` +
      `enforce 形状剖面或零流量）→ 回退 §14 现行默认`,
    )
  } else {
    const p90 = quantileSorted(sorted, TRAJECTORY_QUANTILE)
    baseConcurrency = Math.max(1, Math.ceil(p90))
    rationale.push(
      `baseConcurrency=${baseConcurrency}：并发轨迹在途曲线（${sorted.length} 点 × ` +
      `${profile.trajectory.intervalMs}ms 栅格、max=${max}）取 p90=${p90} 上取整——覆盖九成时段不排队，` +
      `极端峰值交给 burst`,
    )
  }

  // burst ← 高峰 fan-out（最高非空桶代表值），恒 ≥ baseConcurrency（§5.6 派生=C 兜底）。
  let peakBucket: BucketName | null = null
  for (const name of BUCKET_ORDER) {
    if (h[name] > 0) peakBucket = name // 升序遍历 → 最后命中即最高非空桶
  }
  const burst = peakBucket === null ? baseConcurrency : Math.max(baseConcurrency, BUCKET_REPRESENTATIVE[peakBucket])
  if (peakBucket === null) {
    rationale.push(
      `burst=${burst}：fan-out 直方（${profile.fanout.windowMs}ms 滑窗）无活跃窗 → ` +
      `回退 §5.6 派生默认 burst = baseConcurrency`,
    )
  } else {
    rationale.push(
      `burst=${burst}：fan-out 直方（${profile.fanout.windowMs}ms 滑窗）` +
      `'1'=${h['1']}/'2-4'=${h['2-4']}/'5-9'=${h['5-9']}/'10+'=${h['10+']}，` +
      `最高非空桶 '${peakBucket}'（代表值 ${BUCKET_REPRESENTATIVE[peakBucket]}），且恒 ≥ baseConcurrency`,
    )
  }

  // L_target ← 剖面无 TTFT/服务时长面（ShadowTelemetry 采集面四项不含它）→ 维持 M9。
  rationale.push(
    `latencyTargetMs=${M9_LATENCY_TARGET_MS}：剖面无 TTFT/服务时长样本（ShadowTelemetry 不采集该面）→ ` +
    `维持 M9 定版（2026-10-10 DeepSeek median=338 → 350）；校准数据走 usage 事件 ttftMs ` +
    `（summarizeShadowBaseline 的 ttft 分位）`,
  )

  // 附加观察（不直接进建议，报告可读性）：前缀塌缩率 / loop tax。
  const pc = profile.prefixCollapse
  if (pc.samples > 0) {
    rationale.push(
      `前缀塌缩率 ${pc.collapseRate.toFixed(4)}（samples=${pc.samples}、去重 pfx 键=${pc.distinctPfxKeys}）` +
      `——M3/F7 连续观测参考，非本建议输入`,
    )
  }
  if (profile.loopTaxMs !== null) {
    rationale.push(`loop tax ${profile.loopTaxMs}ms（§29.3-C9 直通）——事件循环损耗健康位，非本建议输入`)
  }

  return { baseConcurrency, burst, latencyTargetMs: M9_LATENCY_TARGET_MS, rationale }
}

/** 最近秩分位（输入须已升序；空数组返回 0——调用方先判空）。 */
function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(Math.max(Math.ceil(q * sorted.length) - 1, 0), sorted.length - 1)
  return sorted[idx] ?? 0
}

// ---------- ③ 流式占比 + 429 基线聚合 ----------

/** 聚合输入记录：网关事件流的 (type, payload) 对（只消费 usage / status429，余忽略）。 */
export interface ShadowEventRecord {
  type: GatewayEventType
  payload: GatewayEventMap[GatewayEventType]
}

/** 基线汇总（E15 报告的流式占比 / 429 三态 / TTFT 分位）。 */
export interface ShadowBaselineSummary {
  /** usage 事件总数。 */
  usageTotal: number
  /** stream=true 的 usage 数。 */
  streamCount: number
  /** 流式占比 = streamCount / usageTotal（无 usage 样本时为 0）。 */
  streamRatio: number
  /** TTFT 基线（ttftMs 非 null 的 usage 样本；L_target 校准数据源，无样本时 p 值为 null）。 */
  ttft: { samples: number; p50Ms: number | null; p90Ms: number | null }
  /** 429 三态计数。现行 events.ts 契约仅 absorbed/passthrough 两态；parked 为三态语义预留位（现行恒 0）。 */
  status429: { absorbed: number; parked: number; passthrough: number }
}

/**
 * 流式占比 + 429 基线聚合。纯函数；不认识的字段/事件忽略，非法数值不计
 * （宁缺不错，同 identity-ledger 纪律）。
 */
export function summarizeShadowBaseline(events: readonly ShadowEventRecord[]): ShadowBaselineSummary {
  let usageTotal = 0
  let streamCount = 0
  const ttfts: number[] = []
  const s429 = { absorbed: 0, parked: 0, passthrough: 0 }
  for (const r of events) {
    if (r.type === 'usage') {
      // 判别联合 { type, payload } TS 不做相关收窄——载荷形状由事件契约保证，显式断言。
      const p = r.payload as UsageEventPayload
      usageTotal++
      if (p.stream === true) streamCount++
      if (typeof p.ttftMs === 'number' && Number.isFinite(p.ttftMs) && p.ttftMs >= 0) ttfts.push(p.ttftMs)
    } else if (r.type === 'status429') {
      const p = r.payload as Status429EventPayload
      if (p.action === 'absorbed') s429.absorbed++
      else if (p.action === 'passthrough') s429.passthrough++
      else if ((p.action as string) === 'parked') s429.parked++ // 契约外防御：ndjson 重放/未来三态扩展
    }
  }
  ttfts.sort((a, b) => a - b)
  return {
    usageTotal,
    streamCount,
    streamRatio: usageTotal === 0 ? 0 : streamCount / usageTotal,
    ttft: {
      samples: ttfts.length,
      p50Ms: ttfts.length > 0 ? quantileSorted(ttfts, 0.5) : null,
      p90Ms: ttfts.length > 0 ? quantileSorted(ttfts, 0.9) : null,
    },
    status429: s429,
  }
}

// ---------- ④ 周期快照落盘 ----------

/** 落盘文件形状（shadow-profile.json；JSON 可序列化，kind/version 防误读）。 */
export interface ShadowProfileDumpFile {
  kind: 'agentos-shadow-profile'
  version: 1
  /** 本次落盘时刻（nowImpl 口径）。 */
  ts: number
  timestamps: {
    /** 剖面快照时刻（= profile.collectedAt）。 */
    profileCollectedAt: number
    /** 本 dumper 进程首次落盘时刻。 */
    firstDumpAt: number
    /** 本 dumper 第 n 次落盘（从 1 起）。 */
    dumpCount: number
  }
  /** 剖面快照（ShadowTelemetry.profile() 深拷贝直入）。 */
  profile: ShadowProfile
  /** 判据结果（judgeShadowSampleSize(profile)）。 */
  judge: ShadowSampleJudgement
}

/** 持久化 io 注入面（缺省 node:fs 同步 API；temp+rename 由本模块编排，同 budget.ts 先例）。 */
export interface ShadowFsIo {
  mkdirSync(path: string, opts: { recursive: true }): void
  writeFileSync(path: string, data: string): void
  renameSync(oldPath: string, newPath: string): void
}

/** 落盘启动器参数（telemetry 取结构面 { profile() } 即可——测试可用假件）。 */
export interface ShadowProfileDumpOptions {
  /** 影子遥测源（只调 profile()；enforce 双保险剖面亦可安全落盘，恒判不达标）。 */
  telemetry: Pick<ShadowTelemetry, 'profile'>
  /** 落盘目录；undefined = 不落盘（返回 no-op dumper，同 AuditLog 无配置不报错先例）。 */
  logDir?: string | undefined
  /** 周期 ms（缺省 60000；非有限/≤0 回退缺省）。启动即先落一次，此后每 interval 一次。 */
  intervalMs?: number
  /** 持久化 io 注入（缺省 node:fs 同步 API）。 */
  fsImpl?: ShadowFsIo
  /** 注入时钟（默认 Date.now）。 */
  nowImpl?: () => number
  /** 落盘失败回调（缺省写 stderr 一行告警；测试 seam——fail-open 不抛）。 */
  onError?: (err: unknown) => void
}

/** 落盘句柄（stop 后不再写；幂等可重复调）。 */
export interface ShadowProfileDumper {
  stop(): void
}

/** 周期缺省 ms（§27-E15 工具链：60s 一拍，3–7 天 ≈ 4–7 千条快照判据序列）。 */
export const SHADOW_DUMP_INTERVAL_MS = 60_000

const defaultFsIo: ShadowFsIo = {
  mkdirSync: (p, opts) => fsMkdirSync(p, opts),
  writeFileSync: (p, data) => fsWriteFileSync(p, data),
  renameSync: (o, n) => fsRenameSync(o, n),
}

/**
 * 启动周期快照落盘：logDir/shadow-profile.json（temp+rename 原子写——读者只见
 * 整旧或整新）。启动即落一次，此后每 intervalMs 一次；每次落盘重新取剖面并重跑
 * 判据。落盘失败 fail-open：只告警（onError / stderr 一行），循环继续、绝不抛出。
 * gateway.ts 仅 shadow 态挂载（enforce 恒不构造）；dispose 链调 stop()。
 */
export function startShadowProfileDumping(opts: ShadowProfileDumpOptions): ShadowProfileDumper {
  const logDir = opts.logDir
  const nowFn = typeof opts.nowImpl === 'function' ? opts.nowImpl : Date.now
  const io = opts.fsImpl ?? defaultFsIo
  const intervalMs =
    typeof opts.intervalMs === 'number' && Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
      ? opts.intervalMs
      : SHADOW_DUMP_INTERVAL_MS
  const onError =
    opts.onError ??
    ((err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`agentos shadow-report: 剖面落盘失败（fail-open 继续）: ${msg}\n`)
    })

  // 无落盘目录：no-op（不打定时器、不触 io——同 AuditLog「无配置不落盘」语义）。
  if (typeof logDir !== 'string' || logDir.length === 0) return { stop(): void {} }

  const finalPath = join(logDir, 'shadow-profile.json')
  const tmpPath = `${finalPath}.tmp`
  let stopped = false
  let dumpCount = 0
  let firstDumpAt = 0

  const dumpOnce = (): void => {
    if (stopped) return // stop 后的定时器竞态防御
    try {
      const profile = opts.telemetry.profile()
      const ts = nowFn()
      if (dumpCount === 0) firstDumpAt = ts
      dumpCount++
      const payload: ShadowProfileDumpFile = {
        kind: 'agentos-shadow-profile',
        version: 1,
        ts,
        timestamps: { profileCollectedAt: profile.collectedAt, firstDumpAt, dumpCount },
        profile,
        judge: judgeShadowSampleSize(profile),
      }
      io.mkdirSync(logDir, { recursive: true }) // 幂等：目录中途被删也能自愈
      io.writeFileSync(tmpPath, JSON.stringify(payload, null, 2))
      io.renameSync(tmpPath, finalPath) // 原子换名：读者只见整旧或整新
    } catch (err) {
      try {
        onError(err) // fail-open：告警不抛，等下一拍
      } catch {
        /* 告警通道自身异常也吞掉——落盘面绝不反噬网关 */
      }
    }
  }

  dumpOnce() // 启动即落一拍：shadow 态一启动就有剖面文件可查
  const timer = setInterval(dumpOnce, intervalMs)
  try {
    timer.unref?.() // 纯观测面：绝不托住进程退出（同 AuditLog flush 兜底先例）
  } catch {
    /* 极老环境无 unref——降级为持有定时器，dispose 链 stop() 兜底 */
  }

  return {
    stop(): void {
      stopped = true
      clearInterval(timer)
    },
  }
}
