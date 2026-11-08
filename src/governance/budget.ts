/**
 * budget.ts — BudgetManager 预算管理（设计书 §29.4-2 电源管理，P8 内核）
 *
 * 设计条款：DESIGN.md §29.4-2（每日/每任务 token 预算，超预算暂停受理；
 * 数据源 = tap 的 usage 汇总——供数桥接是壳层的事，本模块只记账）、§17
 * （计费与 token 语义——权重口径依据：canonical 归一后 input 为「重算输入」
 * 全价、cacheRead 缓存命中廉价、cacheWrite 缓存写入溢价、output 全价；
 * 多块 usage 合并取 MAX 不取 SUM 由上游适配层负责，本模块见数就记）。
 *
 * 权重计费口径（§17 账单语义，默认 input+output 全价）：
 *   加权 tokens = input×1 + output×1 + cacheRead×0.1 + cacheWrite×1.25
 *   null 字段按 0（未知 ≠ 0，但记账宁少不虚报——对账由 §29.4-4 兜底）。
 *
 * 超限状态机（flag/pause 两态，电源管理类比）：
 *   flag（正常）──check 判超限──▶ pause（暂停受理，onPause 上升沿恰一次）
 *   pause ──日切自动清零──▶ flag（唯一恢复路径；持续超限不重复回调）
 * 判定口径：check() 在 dayUsed ≥ dayLimit 或 taskUsed ≥ taskLimit 时返回
 * allowed=false 并闩锁进 pause——预算用尽即断流（宁停不超，§29.4-2）；
 * check 是唯一的判定入口，record 只记账不判定（网关准入前问 check）。
 *
 * 日切语义：**本地时区**（注入时钟的 Date 本地字段拼 YYYY-MM-DD，不用 UTC——
 * 单机单用户按墙钟过日子）；日切在 record/check/snapshot 任一入口惰性判定，
 * 自动清零当日台账 + 复位 pause 态（trips 累计计数保留，供观测）。
 *
 * 持久化（当日台账）：temp 文件 + rename 原子写（Windows 安全——半截文件
 * 只会出现在 .tmp，rename 要么整新要么整旧）；persistPath 注入，损坏 →
 * 空账 + corrupt 计数（绝不 throw 拒启）；record 时惰性落盘（不设
 * setInterval，无后台定时器纪律）；写失败计数不抛（record 在热路径上）。
 * io 可注入（同 pool.ts PoolPersistIo 先例），缺省 node:fs 同步 API。
 *
 * 零运行时依赖：仅 node:fs / node:path（node: 内置）；CanonicalUsage 为
 * `import type`（编译期 only，契约见 gateway/usage-adapter.ts 头注）。
 */
import type { CanonicalUsage } from '../gateway/usage-adapter.js';
import { mkdirSync as fsMkdirSync, existsSync as fsExistsSync, readFileSync as fsReadFileSync, renameSync as fsRenameSync, writeFileSync as fsWriteFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------- 类型 ----------

/** §17 计费权重（账单语义分列加权）。 */
export interface UsageWeights {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 默认权重：input+output 全价，cacheRead 一折，cacheWrite 溢价 1.25（§17）。 */
export const DEFAULT_USAGE_WEIGHTS: UsageWeights = { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 };

/** 加权 tokens 纯函数：Σ(字段×权重)，null/非有限/负值字段按 0（宁少不虚报）。 */
export function weightedTokens(usage: CanonicalUsage, w: UsageWeights): number {
  return (
    fieldOrZero(usage.input) * w.input +
    fieldOrZero(usage.output) * w.output +
    fieldOrZero(usage.cacheRead) * w.cacheRead +
    fieldOrZero(usage.cacheWrite) * w.cacheWrite
  );
}

/** 当日台账视图。limitTokens=null = 未设日限额（remaining 亦 null）。 */
export interface DayView {
  /** 本地时区日键 YYYY-MM-DD。 */
  day: string;
  usedTokens: number;
  limitTokens: number | null;
  remainingTokens: number | null;
}

/** 单任务台账视图。limitTokens=null = 未设任务限额。 */
export interface TaskView {
  taskId: string;
  usedTokens: number;
  limitTokens: number | null;
  remainingTokens: number | null;
}

/** 两态（电源管理类比）：flag=正常准入，pause=预算用尽暂停受理。 */
export type BudgetState = 'flag' | 'pause';

/** 超限原因（check 的 reason 与 onPause 载荷共用）。 */
export type BudgetLimitReason = 'day-limit' | 'task-limit';

/** onPause 上升沿载荷（恰一次）。 */
export interface PauseInfo {
  reason: BudgetLimitReason;
  /** 闩锁时刻（注入时钟）。 */
  at: number;
  day: DayView;
  taskId: string;
  task: TaskView;
}

/** 持久化计数（snapshot.persist）。 */
export interface BudgetPersistCounters {
  enabled: boolean;
  /** 启动加载尝试次数。 */
  loads: number;
  /** 原子写成功次数（temp+rename 完成才算）。 */
  saves: number;
  /** 落盘失败次数（不抛，record 热路径不炸）。 */
  errors: number;
  /** 载荷损坏次数（JSON 坏/形状错 → 空账起步）。 */
  corrupt: number;
}

/** 全量观测快照（snapshot()）。 */
export interface BudgetSnapshot {
  state: BudgetState;
  /** pause 态的闩锁原因；flag 态 null。 */
  pausedReason: BudgetLimitReason | null;
  /** pause 闩锁时刻；flag 态 null。 */
  pausedAt: number | null;
  /** 上升沿累计数（进程生命周期，日切复位不清此计数）。 */
  trips: number;
  day: DayView;
  /** 全部有账任务的视图（Map 序 = 首次记账序）。 */
  tasks: TaskView[];
  limits: { dayLimitTokens: number | null; taskLimitTokens: number | null };
  weights: UsageWeights;
  persist: BudgetPersistCounters;
}

/** 持久化 io 注入面（缺省 node:fs 同步 API；temp+rename 由本模块编排）。 */
export interface BudgetPersistIo {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string): void;
  renameSync(oldPath: string, newPath: string): void;
  mkdirSync(path: string, opts: { recursive: true }): void;
}

/** 构造参数（契约面；io 为可测性注入，缺省 node:fs——同 pool.ts 先例）。 */
export interface BudgetManagerOptions {
  /** 日限额（加权 tokens）；缺省/非法 = 不限日额。 */
  dayLimitTokens?: number;
  /** 单任务限额（加权 tokens）；缺省/非法 = 不限任务额。 */
  taskLimitTokens?: number;
  /** §17 权重覆盖（逐键合并进默认表；非法键值忽略用默认）。 */
  weights?: Partial<UsageWeights>;
  /** 注入时钟（默认 Date.now）；日切判定用其 Date **本地**字段。 */
  now?: () => number;
  /** 当日台账持久化路径；缺省 = 不落盘（纯内存）。 */
  persistPath?: string;
  /** 超限闩锁上升沿回调（恰一次；日切复位后再次超限可再触发）。 */
  onPause?: (s: PauseInfo) => void;
  /** 持久化 io 注入（缺省 node:fs 同步 API）。 */
  io?: BudgetPersistIo;
}

/** 落盘台账形状（version/day 键防跨日回魂）。 */
interface PersistedLedger {
  version: 1;
  day: string;
  dayUsedTokens: number;
  tasks: Record<string, number>;
}

// ---------- 小工具 ----------

/** 计费字段兜底：null/非有限/负值按 0。 */
function fieldOrZero(v: number | null): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0;
  return v;
}

/** 限额兜底：缺省/非有限/非正 = 不限额（null）。 */
function limitOrNull(v: number | undefined): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  return v;
}

/** 本地时区日键（注入时钟的 Date 本地字段，不用 UTC——§29.4-2）。 */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}

/**
 * 到下一次本地午夜日切的毫秒数（§29.4-2 预算窗重置点；与 localDayKey 同一口径
 * ——本地时区 Date 字段，不用 UTC）。构造 Date(y, m, day+1, 0,0,0,0) 由 JS 自
 * 动处理月/年进位与 DST；预算窗 = 本地日（唯一恢复路径是日切清零，见文件头
 * 状态机），故 BUDGET_BLOCKED 的 Retry-After 按此值换算。调用方负责向上取整
 * 与 ≥1000 地板（本函数只给原始毫秒，恒为正——恰在午夜瞬间可能得 0）。
 */
export function msUntilLocalDayReset(nowMs: number): number {
  const d = new Date(nowMs);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  return next.getTime() - nowMs;
}

const defaultPersistIo: BudgetPersistIo = {
  existsSync: (p) => fsExistsSync(p),
  readFileSync: (p, enc) => fsReadFileSync(p, enc),
  writeFileSync: (p, data) => fsWriteFileSync(p, data),
  renameSync: (o, n) => fsRenameSync(o, n),
  mkdirSync: (p, opts) => fsMkdirSync(p, opts),
};

/**
 * BudgetManager — 日/任务双限额预算管理器（§29.4-2 字面规格）。
 *
 * 调用方协议（架构师接线）：
 *   1. 桥接器把网关 usage 事件 → record(taskId, usage)（§17 归一后的 canonical 形状）；
 *   2. 网关准入前 → check(taskId)：allowed=false 即该 taskId 停受理（pause 已闩锁）；
 *   3. 日切无需人工干预——任一入口惰性判定，自动清零复位。
 */
export class BudgetManager {
  private readonly nowFn: () => number;
  // 限额字段非 readonly：setLimits（v0.10.0 热切 seam）运行时可改；构造后缺省路径不写。
  private dayLimit: number | null;
  private taskLimit: number | null;
  private readonly weightsOpt: UsageWeights;
  private readonly onPauseFn: ((s: PauseInfo) => void) | null;
  private readonly persistPathOpt: string | null;
  private readonly io: BudgetPersistIo;

  // 台账状态（当日）
  private dayKeyCur: string;
  private dayUsed = 0;
  private readonly tasks = new Map<string, number>();

  // 状态机（flag/pause 两态）
  private stateCur: BudgetState = 'flag';
  private pausedReasonCur: BudgetLimitReason | null = null;
  private pausedAtCur: number | null = null;
  private tripsCount = 0;

  // 持久化
  private readonly persistCounters: BudgetPersistCounters;
  private dirEnsured = false;

  constructor(opts: BudgetManagerOptions = {}) {
    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    this.dayLimit = limitOrNull(opts.dayLimitTokens);
    this.taskLimit = limitOrNull(opts.taskLimitTokens);
    this.weightsOpt = { ...DEFAULT_USAGE_WEIGHTS };
    if (opts.weights !== undefined && typeof opts.weights === 'object') {
      for (const k of Object.keys(DEFAULT_USAGE_WEIGHTS) as Array<keyof UsageWeights>) {
        const v = opts.weights[k];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) this.weightsOpt[k] = v;
      }
    }
    this.onPauseFn = typeof opts.onPause === 'function' ? opts.onPause : null;
    this.persistPathOpt = typeof opts.persistPath === 'string' && opts.persistPath !== '' ? opts.persistPath : null;
    this.io = opts.io ?? defaultPersistIo;
    this.persistCounters = { enabled: this.persistPathOpt !== null, loads: 0, saves: 0, errors: 0, corrupt: 0 };
    this.dayKeyCur = localDayKey(this.nowFn());
    this.loadExisting();
  }

  /**
   * 记账：当日台账累计 + 按 taskId 累计；惰性落盘（无定时器纪律）。
   * 只记账不判定——超限闩锁只发生在 check()（判定入口唯一，见文件头）。
   * pause 态下照常记账（在途请求的 usage 仍要进台账）。
   */
  record(taskId: string, usage: CanonicalUsage): void {
    this.ensureDay();
    // P2 修复（v0.14.3）：weightedTokens 带权重（cacheRead 折算）产出小数，浮点累加
    // 使台账出现 2325159.2 这类小数 token 且误差随累计放大。记账口径整数化（每条
    // 记录四舍五入，单条误差 <1 token，不改变限额判定方向）。
    const w = Math.round(weightedTokens(usage, this.weightsOpt));
    this.dayUsed += w;
    this.tasks.set(taskId, (this.tasks.get(taskId) ?? 0) + w);
    if (this.persistPathOpt !== null) this.persistNow();
  }

  /**
   * 准入判定（唯一判定入口）：day 超限优先报 'day-limit'，其次任务超限报
   * 'task-limit'（≥ 口径：预算用尽即断流，宁停不超）。返回 allowed=false
   * 即闩锁进 pause 并触发 onPause 上升沿恰一次；pause 态下所有 check 一律
   * false 且不再重复回调。日切（ensureDay）自动复位。
   */
  check(taskId: string): {
    allowed: boolean;
    reason?: BudgetLimitReason;
    day: DayView;
    task: TaskView;
  } {
    this.ensureDay();
    const day = this.dayView();
    const task = this.taskView(taskId);
    if (this.stateCur === 'pause') {
      return { allowed: false, reason: this.pausedReasonCur ?? 'day-limit', day, task };
    }
    if (this.dayLimit !== null && this.dayUsed >= this.dayLimit) {
      return this.trip('day-limit', day, task);
    }
    if (this.taskLimit !== null && task.usedTokens >= this.taskLimit) {
      return this.trip('task-limit', day, task);
    }
    return { allowed: true, day, task };
  }

  /** 全量观测快照（先惰性日切，快照即当前真相）。 */
  snapshot(): BudgetSnapshot {
    this.ensureDay();
    const tasks: TaskView[] = [];
    for (const [id] of this.tasks) tasks.push(this.taskView(id));
    return {
      state: this.stateCur,
      pausedReason: this.pausedReasonCur,
      pausedAt: this.pausedAtCur,
      trips: this.tripsCount,
      day: this.dayView(),
      tasks,
      limits: { dayLimitTokens: this.dayLimit, taskLimitTokens: this.taskLimit },
      weights: { ...this.weightsOpt },
      persist: { ...this.persistCounters },
    };
  }

  /**
   * 热切限额（v0.10.0 契约桩；admin 热切 applier 与配置重读共用入口）：只改限额
   * 字段，不触碰状态机——check() 是唯一判定入口：降额到已用以下不回溯闩锁，
   * 下一次 check() 自然 trip；升额**不解除 pause**（唯一恢复路径仍是日切，见
   * 文件头状态机）；trips 计数不清。null = 显式不限额；undefined 键 = 不改动
   * 该侧限额；非法值（≤0/NaN/Infinity）按构造器同款 limitOrNull 兜底 = 不限额。
   * snapshot().limits 立即反映新值。权重刻意不在本 seam 内——日中改记账口径会让
   * 当日台账单位不一致、对账（§29.4-4）失真。热切值不落盘：重启后回到配置文件值。
   */
  setLimits(next: { dayLimitTokens?: number | null; taskLimitTokens?: number | null }): void {
    if (next.dayLimitTokens !== undefined) this.dayLimit = next.dayLimitTokens === null ? null : limitOrNull(next.dayLimitTokens);
    if (next.taskLimitTokens !== undefined) this.taskLimit = next.taskLimitTokens === null ? null : limitOrNull(next.taskLimitTokens);
  }

  // ---------- 内部 ----------

  /** 惰性日切：本地日键变化 → 清零台账 + 复位 pause 态（唯一恢复路径）。 */
  private ensureDay(): void {
    const key = localDayKey(this.nowFn());
    if (key === this.dayKeyCur) return;
    this.dayKeyCur = key;
    this.dayUsed = 0;
    this.tasks.clear();
    this.stateCur = 'flag';
    this.pausedReasonCur = null;
    this.pausedAtCur = null;
  }

  /** 闩锁进 pause：状态置位 + 上升沿回调恰一次（此刻必为 flag 态）。 */
  private trip(reason: BudgetLimitReason, day: DayView, task: TaskView): { allowed: false; reason: BudgetLimitReason; day: DayView; task: TaskView } {
    this.stateCur = 'pause';
    this.pausedReasonCur = reason;
    this.pausedAtCur = this.nowFn();
    this.tripsCount++;
    if (this.onPauseFn) {
      this.onPauseFn({ reason, at: this.pausedAtCur, day, taskId: task.taskId, task });
    }
    return { allowed: false, reason, day, task };
  }

  private dayView(): DayView {
    return {
      day: this.dayKeyCur,
      usedTokens: this.dayUsed,
      limitTokens: this.dayLimit,
      remainingTokens: this.dayLimit === null ? null : Math.max(0, this.dayLimit - this.dayUsed),
    };
  }

  private taskView(taskId: string): TaskView {
    const used = this.tasks.get(taskId) ?? 0;
    return {
      taskId,
      usedTokens: used,
      limitTokens: this.taskLimit,
      remainingTokens: this.taskLimit === null ? null : Math.max(0, this.taskLimit - used),
    };
  }

  /** 启动加载当日台账：损坏/跨日 → 空账起步（corrupt 计数，绝不 throw）。 */
  private loadExisting(): void {
    if (this.persistPathOpt === null) return;
    this.persistCounters.loads++;
    try {
      if (!this.io.existsSync(this.persistPathOpt)) return;
      const raw = this.io.readFileSync(this.persistPathOpt, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPersistedLedger(parsed)) {
        this.persistCounters.corrupt++;
        return;
      }
      // 跨日回魂防护：只有当日键才采纳（昨天的账今天不续）。
      if (parsed.day !== this.dayKeyCur) return;
      this.dayUsed = parsed.dayUsedTokens;
      this.tasks.clear();
      for (const id of Object.keys(parsed.tasks)) {
        const v = parsed.tasks[id];
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) this.tasks.set(id, v);
      }
    } catch {
      this.persistCounters.corrupt++; // 损坏 → 空账 + 告警计数（不 throw，§29.4-2）
    }
  }

  /** 惰性落盘：temp 写 + rename 原子换（Windows 安全），失败计数不抛。 */
  private persistNow(): void {
    const path = this.persistPathOpt;
    if (path === null) return;
    try {
      if (!this.dirEnsured) {
        this.io.mkdirSync(dirname(path), { recursive: true });
        this.dirEnsured = true;
      }
      const ledger: PersistedLedger = {
        version: 1,
        day: this.dayKeyCur,
        dayUsedTokens: this.dayUsed,
        tasks: Object.fromEntries(this.tasks),
      };
      const tmp = path + '.tmp';
      this.io.writeFileSync(tmp, JSON.stringify(ledger));
      this.io.renameSync(tmp, path); // 原子换名：读者只见整旧或整新，无半截
      this.persistCounters.saves++;
    } catch {
      this.persistCounters.errors++; // 磁盘病不炸记账热路径
    }
  }
}

/** 落盘形状机检（版本/日键/数值域逐项；非正 token 数视为形状错）。 */
function isPersistedLedger(v: unknown): v is PersistedLedger {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o['version'] !== 1) return false;
  if (typeof o['day'] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o['day'])) return false;
  if (typeof o['dayUsedTokens'] !== 'number' || !Number.isFinite(o['dayUsedTokens']) || o['dayUsedTokens'] < 0) return false;
  if (typeof o['tasks'] !== 'object' || o['tasks'] === null) return false;
  for (const val of Object.values(o['tasks'] as Record<string, unknown>)) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return false;
  }
  return true;
}
