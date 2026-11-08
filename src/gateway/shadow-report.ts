/**
 * gateway/shadow-report.ts — E15 影子期工具链（§27-E15 行 / §29.1-A2 / §14 回写目标键）
 *
 * 审计定位：ShadowTelemetry.profile() 已产出 JSON 可序列化剖面，但「判据回答 /
 * 落盘 / 回写建议 / 聚合」四件全缺——本模块补齐，全部纯函数 + 一个周期落盘启动器。
 *
 * 四件套 + ⑤序列聚合机检：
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
 *     judge 结果；失败 fail-open 只 stderr 告警）。gateway/core.ts 仅 shadow 态挂载。
 *  ⑤ aggregateShadowDumps / judgeShadowSequence / readShadowDumpSequence：E15
 *     累计判据的 dump 序列聚合机检（v0.9.0 shadow-seq 批）——单拍剖面答不了
 *     「累计攒够没有」（高峰窗判据在单点上最多个位数）：跨拍聚合（高峰拍逐拍
 *     累计，保守下界）+ 跨重启分段（profileCollectedAt 回退三信号）+ 连续性
 *     缺口只报告不否决。操作面 CLI = scripts/shadow-judge.mjs（退出码 0/1/2
 *     供真机门脚本机判）；口径拍板与保守性论证见 docs/shadow-seq-notes.md。
 *
 * 纪律：零运行时依赖（只 import type + node: 内置）；fs/时钟全注入（可测性，
 * 同 budget.ts BudgetPersistIo 先例）；纯函数不触碰模块级状态；绝不修改输入剖面。
 */
import {
  mkdirSync as fsMkdirSync,
  readFileSync as fsReadFileSync,
  renameSync as fsRenameSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs'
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
  /** 429 三态计数。events.ts 契约三态（absorbed/parked/passthrough），parked 自 v0.9.0 真实上报。 */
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
 * gateway/core.ts 仅 shadow 态挂载（enforce 恒不构造）；dispose 链调 stop()。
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

// ---------- ⑤ E15 累计判据：dump 序列聚合机检（跨拍 / 跨重启） ----------

/** 重启分段：同一 dumper 进程生命周期内连续采集的一段（重启识别见 aggregateShadowDumps）。 */
export interface ShadowSequenceSegment {
  /** 段内首拍 ts（升序后最小者）。 */
  firstTs: number
  /** 段内末拍 ts（升序后最大者）。 */
  lastTs: number
  /** 段内拍数。 */
  dumps: number
  /** 段内末拍 prefixCollapse.samples（该进程运行至末拍的累计到达下界；段内单调不减）。 */
  endSamples: number
}

/** dump 序列聚合（E15 累计判据的序列面）。纯数据、JSON 可序列化。 */
export interface ShadowSequenceAggregate {
  /** 聚合计入的采样拍总数（形状合法 + 完全同拍去重后）。 */
  dumps: number
  /**
   * 跨拍有效样本 = 序列 max(profile.prefixCollapse.samples)。滚动 256 窗只进不出 ⇒
   * 单拍值 = 该进程启动以来累计到达的下界（饱和 256），重启清零 ⇒ 序列 max 保证
   * 「至少一个进程段攒够下界」——跨重启的 200 下界由分段（segments）+ max 补证：
   * 200 必须是单一进程段内的连续观测（两段各 120 拼不成一段 200，观测连续性语义）。
   */
  validSamples: number
  /**
   * 高峰拍累计 = 每拍 ('5-9'+'10+') 直方和 >0 计 1 拍。
   * **语义：观察到 fan-out≥5 高峰的采样拍数**——与单点判据 fanout4Windows
   * （「当前 5s 滑窗内的 identityKey 数」点值）单位不同且方向保守：60s 采样拍
   * 只观察 ≤5s 滑窗（≈≤8.3% 时间覆盖），拍间高峰不可见 ⇒ 该累计恒为真实高峰
   * 窗数的下界；桶界决定被计拍必然 fan-out≥5 ≥ 4，永不虚报。
   */
  peakWindows: number
  /** 重启分段（升序后逐拍识别；≥1 段——空序列为 []）。 */
  segments: ShadowSequenceSegment[]
  /** 拍间连续性（段内相邻拍 ts 间距；**只报告不否决**——E15 判据原文只有两条样本判据）。 */
  continuity: {
    /** 超过 gap 阈值（intervalMs×3，缺省 180000ms）的缺口数。 */
    gaps: number
    /** 最长缺口 ms（无缺口为 0）。 */
    longestGapMs: number
  }
}

/** 聚合选项（全可缺省）。 */
export interface ShadowSequenceAggregateOptions {
  /** 拍间隔 ms（缺省 = SHADOW_DUMP_INTERVAL_MS 60000）；gap 阈值 = ×3。非有限/≤0 回退缺省。 */
  intervalMs?: number
}

/** dump 形状防御校验（readShadowDumpSequence / aggregateShadowDumps 共用；宁缺不错，同基线聚合纪律）。 */
function isDumpShaped(d: unknown): d is ShadowProfileDumpFile {
  if (typeof d !== 'object' || d === null) return false
  const o = d as Partial<ShadowProfileDumpFile>
  const t = o.timestamps
  const prof = o.profile
  // P3-19（防御收口）：`timestamps: null` / `profile: {}`（或 prefixCollapse/fanout/
  // histogram 缺件非对象）原实现直接下钻会 TypeError，经 aggregateShadowDumps 的
  // filter 逃逸炸调用方（typeof null === 'object' 过掉了首道 null 闸）。畸形拍
  // 一律安全判 false（宁缺不错跳过），与函数头「形状不符防御跳过」纪律同口径。
  if (t === null || typeof t !== 'object' || prof === null || typeof prof !== 'object') return false
  const pc = (prof as { prefixCollapse?: unknown }).prefixCollapse
  const fanout = (prof as { fanout?: unknown }).fanout
  const hist = fanout !== null && typeof fanout === 'object'
    ? (fanout as { histogram?: unknown }).histogram
    : null
  if (pc === null || typeof pc !== 'object' || hist === null || typeof hist !== 'object') return false
  const tsRec = t as { profileCollectedAt?: unknown; firstDumpAt?: unknown; dumpCount?: unknown }
  const pcRec = pc as { samples?: unknown }
  const histRec = hist as Record<string, unknown>
  return (
    typeof o.ts === 'number' &&
    typeof tsRec.profileCollectedAt === 'number' &&
    typeof tsRec.firstDumpAt === 'number' &&
    typeof tsRec.dumpCount === 'number' &&
    typeof pcRec.samples === 'number' &&
    typeof histRec['5-9'] === 'number' &&
    typeof histRec['10+'] === 'number'
  )
}

/**
 * dump 序列聚合：一串快照拍 → E15 累计判据面（样本 max / 高峰拍累计 / 分段 / 连续性）。
 * 纯函数：不修改输入、JSON 可序列化；乱序输入按 ts 升序**稳定**排序后处理；
 * 形状不符条目防御跳过（宁缺不错）；完全同拍（ts/dumpCount/profileCollectedAt/
 * firstDumpAt 四元组全等）折叠一拍——快照器同文件双采防御，防判据虚增。
 *
 * 重启分段三信号（升序后逐拍对前一拍比对，任一命中即新段）：
 *  ① `timestamps.profileCollectedAt` 回退——规格定案主信号（时钟重置/乱序修正形态）；
 *  ② `timestamps.dumpCount` 回退——新进程从 1 重数（同进程恒 +1）；真机 wall clock
 *     重启 collectedAt 不回退，实际检测由本信号承载；
 *  ③ `timestamps.firstDumpAt` 变化——同进程恒定 = 进程指纹。
 * 段间大空档是进程停机不是拍间漏采，**不计**连续性缺口（停机已由分段如实呈现）。
 */
export function aggregateShadowDumps(
  dumps: readonly ShadowProfileDumpFile[],
  opts?: ShadowSequenceAggregateOptions,
): ShadowSequenceAggregate {
  const intervalMs =
    typeof opts?.intervalMs === 'number' && Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
      ? opts.intervalMs
      : SHADOW_DUMP_INTERVAL_MS
  const gapThresholdMs = intervalMs * 3

  // 稳定排序（同 ts 保输入序）+ 完全同拍去重（排序后重复项必相邻）。
  const sorted = dumps.filter(isDumpShaped).sort((a, b) => a.ts - b.ts)
  const kept: ShadowProfileDumpFile[] = []
  for (const d of sorted) {
    const prev = kept[kept.length - 1]
    if (
      prev !== undefined &&
      prev.ts === d.ts &&
      prev.timestamps.dumpCount === d.timestamps.dumpCount &&
      prev.timestamps.profileCollectedAt === d.timestamps.profileCollectedAt &&
      prev.timestamps.firstDumpAt === d.timestamps.firstDumpAt
    ) {
      continue // 同一快照被采两次：只计一拍（对判据只可能防虚增，方向保守）
    }
    kept.push(d)
  }

  const segments: ShadowSequenceSegment[] = []
  let validSamples = 0
  let peakWindows = 0
  let gaps = 0
  let longestGapMs = 0
  let prev: ShadowProfileDumpFile | undefined

  for (const d of kept) {
    const samples = d.profile.prefixCollapse.samples
    // 重启分段三信号（任一命中即新段；首拍必开新段）：
    //  ① profileCollectedAt 回退——规格定案主信号（时钟重置/乱序修正形态）；
    //  ② dumpCount 回退——新进程从 1 重数（同进程恒 +1）；真机 wall clock 重启
    //     collectedAt 不回退，实际检测由本信号承载；
    //  ③ firstDumpAt 变化——同进程恒定 = 进程指纹。
    if (
      prev === undefined ||
      d.timestamps.profileCollectedAt < prev.timestamps.profileCollectedAt ||
      d.timestamps.dumpCount < prev.timestamps.dumpCount ||
      d.timestamps.firstDumpAt !== prev.timestamps.firstDumpAt
    ) {
      segments.push({ firstTs: d.ts, lastTs: d.ts, dumps: 1, endSamples: samples })
    } else {
      const seg = segments[segments.length - 1]
      if (seg !== undefined) {
        seg.lastTs = d.ts
        seg.dumps += 1
        seg.endSamples = samples
      }
      const gapMs = d.ts - prev.ts
      if (gapMs > gapThresholdMs) {
        gaps += 1
        if (gapMs > longestGapMs) longestGapMs = gapMs
      }
    }
    if (samples > validSamples) validSamples = samples // NaN 不入 max（宁缺不错）
    if (d.profile.fanout.histogram['5-9'] + d.profile.fanout.histogram['10+'] > 0) peakWindows += 1
    prev = d
  }

  return { dumps: kept.length, validSamples, peakWindows, segments, continuity: { gaps, longestGapMs } }
}

/** E15 判据的序列版结果（聚合 + 判定 + 人读中文明细；JSON 可序列化，随报告落盘）。 */
export interface ShadowSequenceJudgement {
  /** 有效样本（序列 max 口径）。 */
  validSamples: number
  /** 高峰拍累计（观察到高峰的采样拍数，保守下界）。 */
  peakWindows: number
  /** 重启分段数。 */
  segments: number
  /** 连续性缺口数（只报告不否决）。 */
  gaps: number
  /** 最长缺口 ms（无缺口为 0）。 */
  longestGapMs: number
  /** 双判据同时达标（缺口不参与判定）。 */
  pass: boolean
  /** 人读中文明细（含两判据数值、分段数、最长 gap 与缺口指认）。 */
  detail: string
}

/**
 * 序列版判据器：聚合面 → E15 采集是否足够的回答。纯函数，阈值缺省复用
 * SHADOW_JUDGE_DEFAULTS（§27-E15 判据原文数值单一事实源）。边界语义同单点版：
 * 恰 minValidSamples / 恰 minFanout4Windows 即达标（≥ 语义）；连续性缺口**只报告
 * 不否决**——判据原文只有两条样本判据，缺口提示操作者检查快照采集/停机，决定权在人。
 */
export function judgeShadowSequence(
  agg: ShadowSequenceAggregate,
  thresholds?: ShadowJudgeThresholds,
): ShadowSequenceJudgement {
  const minSamples = pickThreshold(thresholds?.minValidSamples, SHADOW_JUDGE_DEFAULTS.minValidSamples)
  const minFanout = pickThreshold(thresholds?.minFanout4Windows, SHADOW_JUDGE_DEFAULTS.minFanout4Windows)
  const missing: string[] = []
  if (agg.validSamples < minSamples) missing.push(`缺有效样本（${agg.validSamples}<${minSamples}）`)
  if (agg.peakWindows < minFanout) missing.push(`缺高峰拍（${agg.peakWindows}<${minFanout}）`)
  const pass = missing.length === 0
  const detail =
    `有效样本 ${agg.validSamples}/${minSamples}` +
    `（dump 序列 max 口径：滚动窗饱和下界、跨重启由 ${agg.segments.length} 段分段补证）；` +
    `高峰拍 ${agg.peakWindows}/${minFanout}（观察到 fan-out≥5 高峰的采样拍累计，60s 拍≈保守下界）；` +
    `分段 ${agg.segments.length} 段、gap ${agg.continuity.gaps} 处、最长缺口 ${agg.continuity.longestGapMs}ms` +
    (pass ? ' → 判据达标' : ` → 未达标：${missing.join('、')}（缺口只报告不否决）`)
  return {
    validSamples: agg.validSamples,
    peakWindows: agg.peakWindows,
    segments: agg.segments.length,
    gaps: agg.continuity.gaps,
    longestGapMs: agg.continuity.longestGapMs,
    pass,
    detail,
  }
}

/** 读侧 io 注入面（缺省 node:fs 同步 readFileSync；照 ShadowFsIo 先例）。 */
export interface ShadowDumpReadIo {
  readFileSync(path: string, encoding: 'utf8'): string
}

const defaultReadIo: ShadowDumpReadIo = {
  readFileSync: (p, enc) => fsReadFileSync(p, enc),
}

/**
 * 读 dump 序列：逐路径读文件 + 形状校验，好文件按传入序返回，坏文件跳过并记
 * warning（fail-open 不抛，照落盘面同款纪律；缺省 warning 写 stderr 一行）。
 * 调用方决定传哪些路径（目录展开/去重是 CLI 侧职责）；测试注入 io + onWarning。
 */
export function readShadowDumpSequence(
  paths: readonly string[],
  io?: ShadowDumpReadIo,
  onWarning?: (path: string, reason: string) => void,
): ShadowProfileDumpFile[] {
  const reader = io ?? defaultReadIo
  const warn =
    onWarning ??
    ((path: string, reason: string): void => {
      process.stderr.write(`agentos shadow-report: dump 读取跳过 ${path}（${reason}；fail-open 继续）\n`)
    })
  const out: ShadowProfileDumpFile[] = []
  for (const p of paths) {
    try {
      const doc: unknown = JSON.parse(reader.readFileSync(p, 'utf8'))
      if (!isDumpShaped(doc)) {
        warn(p, '形状不符（ts/timestamps/profile 缺失或缺字段）')
        continue
      }
      out.push(doc)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      warn(p, msg) // JSON 解析失败 / io 异常：跳过不抛
    }
  }
  return out
}
