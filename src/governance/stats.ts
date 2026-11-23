/**
 * stats.ts — ndjson 审计 + 自健康（设计书 §11 / §13.2 / §14.2 / §29.3-C9，模块 B8 的 TS 移植）。
 *
 * 审计纪律（§14.2）：ndjson 不落 key、不落 key 前缀、不落完整请求体；
 * 身份只落档位计数，不落身份键原文——本类只负责「调用方给什么写什么」的
 * 批量落盘与背压，脱敏责任在写入方（GatewayError.context 等构造点）。
 *
 * 批量写 + 背压丢弃（§13.2 事件循环纪律）：写经 queueMicrotask 批量刷新，
 * 单次 appendFile；缓冲超 maxBuffered（默认 256 行）丢最旧并计数可见；
 * 写盘失败计数不抛（观测永不反噬主路径）。
 *
 * 自健康（C9）：loop lag 采样（默认每秒一拍，超出部分即事件循环滞后），
 * P50/95/99 + RSS/heap；连续超标产生「建议 standalone」事件。
 *
 * 零依赖：仅 node: 内置模块。
 *
 * 专测见 tests/stats/（audit-log.test.mjs：批量 flush / 背压丢弃 / followEvents 行种）。
 */
import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { GatewayEvents } from '../gateway/events.js';

/** 审计计数（/scheduler/self 快速查看；dropped/writeErrors 可见即纪律）。 */
export interface AuditStats {
  /** 已受理行数。 */
  lines: number;
  /** 写盘失败吞掉的行数（计数不抛）。 */
  writeErrors: number;
  /** 背压丢弃的最旧行数。 */
  dropped: number;
}

export interface AuditLogOptions {
  /**
   * 审计文件名（默认 'scheduler.ndjson'，网关调用点行为不变）：与 logDir join
   * 成落盘路径。壳层审计传 'agentos-shell.ndjson' 落独立平铺文件（P2-3：此前
   * 壳调用点把完整文件路径当 logDir 传入 ⇒ 实落 `<logDir>/agentos-shell.ndjson/
   * scheduler.ndjson` 目录套文件）。
   */
  fileName?: string;
  /** 定时刷新间隔 ms（默认 0 = 仅 microtask 即时刷；>0 时启用 unref 定时器兜底）。 */
  flushEveryMs?: number;
  /** 缓冲上限行数（默认 256；超出丢最旧，dropped 计数）。 */
  maxBuffered?: number;
  /** 内存环形 recent 上限（默认 100）。 */
  recentMax?: number;
  /**
   * 审计文件轮转阈值字节（默认 16 MiB）：flush 追加前文件超限则先 rename 为
   * `<file>.1`（单代轮转，旧 .1 覆盖丢弃）。null = 关闭轮转（行为与无轮转版一致）。
   */
  maxFileBytes?: number | null;
}

/**
 * ndjson 审计：批量缓冲 + 刷新，失败计数不抛。
 * logDir 为 undefined 时完全不落盘（仅内存 recent/stats）——无配置不报错。
 */
export class AuditLog {
  /** 审计文件绝对路径；undefined = 不落盘模式。 */
  readonly file: string | undefined;
  readonly recent: string[] = [];
  readonly stats: AuditStats = { lines: 0, writeErrors: 0, dropped: 0 };

  private readonly buf: string[] = [];
  private readonly maxBuffered: number;
  private readonly recentMax: number;
  /** 轮转阈值字节；null = 关闭轮转。 */
  private readonly maxFileBytes: number | null;
  /** followEvents 幂等登记（同一事件流只跟一次）。 */
  private readonly followed = new Set<GatewayEvents>();
  /** flush 串行链（pool.ts writeChain 同款）：并发 flush 排队执行，返回 = 本轮已落盘。 */
  private writeChain: Promise<void> = Promise.resolve();
  private dirEnsured = false;
  private timer: NodeJS.Timeout | undefined;

  /** @param logDir 审计目录（undefined = 不落盘）；文件名 opts.fileName（默认 scheduler.ndjson）。 */
  constructor(logDir: string | undefined, opts: AuditLogOptions = {}) {
    this.file = logDir === undefined ? undefined : join(logDir, opts.fileName ?? 'scheduler.ndjson');
    this.maxBuffered = opts.maxBuffered ?? 256;
    this.recentMax = opts.recentMax ?? 100;
    this.maxFileBytes = opts.maxFileBytes === null ? null : opts.maxFileBytes ?? 16 * 1024 * 1024;
    const every = opts.flushEveryMs ?? 0;
    if (this.file !== undefined && every > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, every);
      this.timer.unref?.();
    }
  }

  /**
   * 受理一条审计记录：序列化进缓冲，异步批量落盘。
   * @param entry 记录字段（调用方脱敏：绝不含 key / key 前缀 / 完整请求体，§14.2）
   */
  write(entry: Record<string, unknown>): void {
    const line = JSON.stringify({ t: new Date().toISOString(), ...entry });
    this.buf.push(line);
    this.recent.push(line);
    if (this.recent.length > this.recentMax) this.recent.shift();
    this.stats.lines++;
    if (this.buf.length > this.maxBuffered) {
      // 背压保护：写盘跟不上时丢弃最旧（计数可见）。P3：按**行**计数——
      // 此前每 write 最多记 1（按事件），一次丢弃 N 行只计 1，dropped 永远
      // 低估（「dropped 可见即纪律」的对账口径失真）。
      const excess = this.buf.length - this.maxBuffered;
      this.buf.splice(0, excess);
      this.stats.dropped += excess;
    }
    queueMicrotask(() => {
      void this.flush();
    });
  }

  /**
   * 把当前缓冲整体 append 到 ndjson 文件；失败计数不抛。
   * v0.20.1 TEST-1（产品面收口）：flush 串行化（writeChain）——此前 `flushing`
   * 布尔早退让「flush 在途」期间的 dispose()/并发 flush() 直接返回，缓冲残留
   * ⇒ close 后读审计少行（budget-enforce ⑥ 实测 ok 行 1/2；session-salt 20%
   * flake 的另一半根因）。现在并发/续轮 flush 排队执行，返回 = 本轮已落盘；
   * dispose 循环冲到缓冲清空为止。
   */
  flush(): Promise<void> {
    const run = this.writeChain.then(() => this.doFlush());
    this.writeChain = run.catch(() => { /* 链不断：单轮失败不影响后续轮 */ });
    return run;
  }

  private async doFlush(): Promise<void> {
    // v0.20.1：先排水再判 file——无 logDir（纯内存模式）时 buf 也必须清空，
    // 否则 dispose 的「冲到缓冲清空」循环永真（dbg-apply 实测 cleanup 挂死）。
    const batch = this.buf.splice(0, this.buf.length);
    if (batch.length === 0 || this.file === undefined) return;
    try {
      if (!this.dirEnsured) {
        await mkdir(join(this.file, '..'), { recursive: true });
        this.dirEnsured = true;
      }
      await this.maybeRotate();
      await appendFile(this.file, `${batch.join('\n')}\n`, 'utf8');
    } catch {
      this.stats.writeErrors += batch.length;
    }
  }

  /**
   * 追加前轮转检查（单代轮转）：文件超过 maxFileBytes 时把现有文件 rename 为
   * `<file>.1`（旧 .1 先删后改名 = 覆盖丢弃；Windows rename 不覆盖已存在目标），
   * 轮转成功在 recent 插一行 LOG_ROTATED（审计对账用，不进 stats.lines/不落盘）。
   * stat/rename/rm 失败按现有纪律吞掉并计 writeErrors（+1），不阻断本次 append。
   */
  private async maybeRotate(): Promise<void> {
    if (this.maxFileBytes === null || this.file === undefined) return;
    try {
      const st = await stat(this.file).catch((e: NodeJS.ErrnoException) => {
        if (e?.code === 'ENOENT') return undefined; // 首次落盘前文件不存在 = 无需轮转
        throw e;
      });
      if (st === undefined || st.size <= this.maxFileBytes) return;
      const rotated = `${this.file}.1`;
      try {
        await rm(rotated, { force: true });
      } catch {
        // 旧 .1 删除失败随外层吞掉（rename 会再失败一次并入计数）。
      }
      await rename(this.file, rotated);
      const line = JSON.stringify({
        event: 'LOG_ROTATED',
        file: basename(this.file),
        bytes: st.size,
      });
      this.recent.push(line);
      if (this.recent.length > this.recentMax) this.recent.shift();
    } catch {
      this.stats.writeErrors += 1;
    }
  }

  /** 终态：停定时器并冲刷残留缓冲（gateway 关停时调用）。
   *  v0.20.1：循环冲到缓冲清空——dispose 返回时**所有**已 write 的行必已落盘
   *  （writeChain 串行化保证与在途 flush 排队；drain 期新 write 也被覆盖）。 */
  async dispose(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (;;) {
      await this.flush();
      if (this.buf.length === 0) break;
    }
  }

  /**
   * 跟随网关事件流落审计行（telemetry-notes §2.3 订阅拓扑 + §5.3/§8 行种表）：
   * usage→USAGE、circuit→CIRCUIT、cache(alert)→CACHE_DROP_ALERT、
   * cache_migrate→CACHE_MIGRATE、cache_churn→CACHE_CHURN。字段只含哈希身份键/
   * upstream id/数字（§14.2 隐私纪律）。createGateway 构造期挂载（§6.2：消除
   * 「首个管理面请求前无审计行」窗口）。幂等：同一事件流重复 follow 只登记一次。
   */
  followEvents(events: GatewayEvents): void {
    if (this.followed.has(events)) return;
    this.followed.add(events);
    events.on('usage', (u) => {
      this.write({
        event: 'USAGE', id: u.id, upstream: u.upstream,
        identityKey: u.identityKey, identityMode: u.identityMode, stream: u.stream,
        vendor: u.vendor, usagePresent: u.usagePresent,
        input: u.usage?.input ?? null, output: u.usage?.output ?? null,
        cacheRead: u.usage?.cacheRead ?? null, cacheWrite: u.usage?.cacheWrite ?? null,
        total: u.usage?.total ?? null, ttftMs: u.ttftMs, simCache: u.simCache,
      });
    });
    events.on('circuit', (c) => {
      this.write({ event: 'CIRCUIT', upstream: c.upstream, from: c.from, to: c.to, why: c.why });
    });
    events.on('cache', (c) => {
      if (c.kind === 'alert') {
        this.write({
          event: 'CACHE_DROP_ALERT', upstream: c.upstream, dropRatio: c.dropRatio,
          baselineRate: c.baselineRate, recentRate: c.recentRate, samples: c.samples, detail: c.detail,
        });
      }
    });
    events.on('cache_migrate', (m) => {
      this.write({ event: 'CACHE_MIGRATE', pool: m.pool, key8: m.key8, from: m.from, to: m.to, why: m.why });
    });
    events.on('cache_churn', (c) => {
      this.write({
        event: 'CACHE_CHURN', pool: c.pool, windowCount: c.windowCount,
        threshold: c.threshold, windowMs: c.windowMs, count: c.count, detail: c.detail,
      });
    });
  }
}

export interface SelfHealthOptions {
  /** lag 告警阈值 ms（默认 50）。 */
  lagWarnMs?: number;
  /** 环形样本上限（默认 120 ≈ 2 分钟）。 */
  maxSamples?: number;
  /** 采样间隔 ms（默认 1000；tick 亦可可被外部驱动）。 */
  intervalMs?: number;
  /** 是否自动启动内部采样定时器（默认 true，对齐 JS 版行为）。 */
  autoStart?: boolean;
}

/** 自健康快照：契约要求 p50/p95/p99 三键；其余为 §11 可观测性附加字段。 */
export interface SelfHealthSnapshot {
  p50: number;
  p95: number;
  p99: number;
  lagWarnCount: number;
  suggestStandalone: boolean;
  rssMB: number;
  heapMB: number;
  nodeUptimeS: number;
}

/**
 * 自健康（C9）：loop lag 采样 + RSS；lag 连续超标 ≥10 拍产生「建议 standalone」。
 * tick() 公开，gateway 亦可外部驱动（契约形态）；默认自带 unref 定时器。
 */
export class SelfHealth {
  readonly samples: number[] = [];
  lagWarnCount = 0;
  suggestStandalone = false;

  private readonly lagWarnMs: number;
  private readonly maxSamples: number;
  private readonly intervalMs: number;
  /** suggestStandalone 撤销滞回计数（P3 恢复路径；回到阈内累计 3 拍才撤）。 */
  private standbyRetract = 0;
  /** 连续超阈拍数（P3 置位判据 warnStreak ≥ 10；撤销后清零重来——累计的
   * lagWarnCount 不承担置位语义，否则撤销即被历史计数顶回）。 */
  private warnStreak = 0;
  private last = Date.now();
  private timer: NodeJS.Timeout | undefined;

  constructor(opts: SelfHealthOptions = {}) {
    this.lagWarnMs = opts.lagWarnMs ?? 50;
    this.maxSamples = opts.maxSamples ?? 120;
    this.intervalMs = opts.intervalMs ?? 1000;
    if (opts.autoStart ?? true) this.start();
  }

  /** 启动内部采样定时器（unref，不阻进程退出）。 */
  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  /** 采样一拍：以「实际间隔 − 标称间隔」为 loop lag 样本，超标计数。 */
  tick(): void {
    const now = Date.now();
    const lag = now - this.last - this.intervalMs;
    // P3（审计：睡眠唤醒后假「建议 standalone」无恢复）：时钟跳变防线——
    // 系统睡眠/挂起/调试暂停后 now-last 含整段冻结时长，唤醒首拍 lag 巨大：
    // ① 该样本不是真实事件循环滞后（进环会污染 p50/p95/p99 一整轮）；
    // ② 连续唤醒风暴可把 lagWarnCount 顶过 10 → suggestStandalone 永久置位
    //   （旧实现无任何复位路径 = 「无恢复」）。跳变拍直接重锚 last，样本与
    //   滞后计数都不喂（跳变阈取 intervalMs×4：正常事件循环卡顿远低于此）。
    if (lag > this.intervalMs * 4) {
      this.last = now;
      return;
    }
    this.samples.push(lag);
    if (this.samples.length > this.maxSamples) this.samples.shift();
    if (lag > this.lagWarnMs) {
      this.lagWarnCount++;
      this.standbyRetract = 0; // 滞回中断：超阈拍清撤销计数
      this.warnStreak++;
      if (this.warnStreak >= 10) this.suggestStandalone = true;
    } else if (this.suggestStandalone) {
      // 恢复路径：回到阈内 → 撤销建议（反向计 3 拍滞回，防在阈上抖动翻转；
      // lagWarnCount 保留累计观测值不复位——它是「历史发生过」的事实计数）。
      this.standbyRetract++;
      if (this.standbyRetract >= 3) {
        this.suggestStandalone = false;
        this.warnStreak = 0; // streak 语义：撤销后重新连续累计才可再置位
      }
    } else {
      this.standbyRetract = 0;
      this.warnStreak = 0;
    }
    this.last = now;
  }

  /** 分位数（无样本返回 0，契约快照为 number）。公式与 JS 版一致：floor(n·p) 夹到末位。 */
  pct(p: number): number {
    if (this.samples.length === 0) return 0;
    const s = [...this.samples].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  }

  /** 快照（§11 / C9）。 */
  snapshot(): SelfHealthSnapshot {
    const mem = process.memoryUsage();
    return {
      p50: this.pct(0.5),
      p95: this.pct(0.95),
      p99: this.pct(0.99),
      lagWarnCount: this.lagWarnCount,
      suggestStandalone: this.suggestStandalone,
      rssMB: Math.round(mem.rss / 1024 / 1024),
      heapMB: Math.round(mem.heapUsed / 1024 / 1024),
      nodeUptimeS: Math.round(process.uptime()),
    };
  }

  /** 停止采样定时器。 */
  dispose(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
