/**
 * reconcile.ts — DeliveryLedger usage 对账台账（设计书 §29.4-4 记账员，P8 内核）
 *
 * 设计条款：DESIGN.md §29.4-4（网关重启/断流残余「上游已计费但 dsh 没收到
 * 结果」逐条对账：请求 id × 上游 usage × 交付状态）、§6.4（原语异常终止
 * PRIMITIVE_BROKEN——break 事实的上游来源）、§31（流式中断的计费残余：
 * 对账是兜底，不承诺归零）。
 *
 * 三事实 append-only ndjson（行形状 = { kind, id, t, upstream?, reason? }）：
 *   commit(id, upstream)  准入放行（admission admitted 桥接）
 *   deliver(id)           结果交付 dsh（usage 事件桥接）
 *   break(id, reason)     原语异常终止 / 离场无果（left broken 桥接）
 * 字段名 id/t 与网关审计行（stats.ts AuditLog）**对齐**——对账时按 id join
 * 可交叉验证「网关账 vs 交付账」（§29.4-4）。
 *
 * 崩溃残余语义：loadExisting 读已有文件进内存视图，凡 commit 后无
 * deliver/break 结局者标 **stale**——正是「上游已计费但 dsh 没收到结果」
 * 的候选集（是否真计费由 usage join 判定，台账只标状态）。
 *
 * 纪律：
 *  - append 失败（磁盘等）**不 throw**：内存视图先行（先内存后落盘，顺序
 *    保证一致），落盘失败计数进 snapshot（appendErrors）；
 *  - 重复 deliver/break 幂等（首次生效——终态不重复落行，重放安全）；
 *    重复 commit 同 id 同理（幂等吸收，duplicates 计数）；
 *  - 无 commit 在案的 deliver/break：事实照落（对账 log 是事实流水），
 *    活记账路径归入 unattributed 计数（数据质量信号，进 snapshot 不进
 *    perUpstream）；loadExisting 重放不计数（P3-17：同一无主事实事发 boot
 *    已计过，每次 boot 重放累加 = 跨 boot 重复计数）；
 *  - fs 可注入（契约面 Pick<typeof import('node:fs'), ...>），缺省真 fs；
 *    path 缺省 = 纯内存模式（不落盘，测试/观测两用）。
 *
 * 零运行时依赖：仅 node:fs / node:path（node: 内置）。
 */
import { existsSync as fsExistsSync, readFileSync as fsReadFileSync, appendFileSync as fsAppendFileSync, mkdirSync as fsMkdirSync, statSync as fsStatSync, renameSync as fsRenameSync, rmSync as fsRmSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------- 类型 ----------

/** 事实种类：commit 准入 / deliver 交付 / break 异常终止。 */
export type LedgerFactKind = 'commit' | 'deliver' | 'break';

/** ndjson 单行事实（字段名 id/t 与网关审计行对齐，可 join 交叉验证）。 */
export interface LedgerFact {
  kind: LedgerFactKind;
  /** 请求 id（网关审计行的 id 同域同值——join 键）。 */
  id: string;
  /** 事实时刻 ms（注入时钟）。 */
  t: number;
  /** commit 时：upstream id。 */
  upstream?: string;
  /** break 时：结构化原因（PRIMITIVE_BROKEN / left-broken / key-exhausted 等）。 */
  reason?: string;
}

/** 单 upstream 对账视图。 */
export interface UpstreamLedgerView {
  /** 该 upstream 名下不同请求 id 数（= open + delivered + broken + stale）。 */
  committed: number;
  delivered: number;
  broken: number;
  /** 崩溃残余：commit 后无结局（「上游已计费但 dsh 没收到结果」候选集）。 */
  stale: number;
}

/** 对账报告（reconcileReport()）：按 upstream 分组 + 全局合计。 */
export interface ReconcileReport {
  /** 按 commit 的 upstream 分组；无主事实（unattributed）不入此表。 */
  perUpstream: Record<string, UpstreamLedgerView>;
  /** 全局合计；open = 在途未结局（不含 stale）。 */
  totals: UpstreamLedgerView & { open: number };
}

/** 台账观测快照（snapshot()）。 */
export interface DeliveryLedgerSnapshot {
  /** 落盘路径；null = 纯内存模式。 */
  path: string | null;
  /** 内存视图中不同请求 id 数。 */
  tracked: number;
  /** 在途未结局（本进程 commit 后未 deliver/break）。 */
  open: number;
  /** 崩溃残余（loadExisting 时仍 open 者被打标）。 */
  stale: number;
  /** loadExisting 累计解析成功行数（多次调用累加）。 */
  loadedFacts: number;
  /** loadExisting 无法解析/形状非法的行数。 */
  parseErrors: number;
  /** 本进程经 API 生效追加的事实数（幂等吸收的不计）。 */
  factsAppended: number;
  /** 落盘成功次数。 */
  writes: number;
  /** 落盘失败次数（不 throw）。 */
  appendErrors: number;
  /** 幂等吸收的重复事实数（重复 commit/deliver/break）。 */
  duplicates: number;
  /** 无 commit 在案的 deliver/break 数（数据质量信号）。 */
  unattributed: number;
}

/** 契约 fs 注入面（Pick<typeof import('node:fs'), ...> 字面）。 */
export type LedgerFs = Pick<typeof import('node:fs'), 'existsSync' | 'readFileSync' | 'appendFileSync' | 'mkdirSync'>;

/** 内存视图容量上界（P3-6，与 pool.ts SID_TRACK_CAP 同级的有界纪律）。
 * 满时驱逐**终态条目**（delivered/broken 按插入序最旧）；open/stale 不逐
 * （在途/崩溃残余是对账语义的本体，逐出即丢候选集）。终态逐尽仍超容 =
 * 防御性暂超（无终态可逐说明全是活账），等待终态化后回收。 */
const LEDGER_VIEW_CAP = 8192;

/** ndjson 单代轮转阈值（P3-6，与 stats.ts AuditLog maxFileBytes 缺省同款 16MiB）。 */
const LEDGER_ROTATE_BYTES = 16 * 1024 * 1024;

/** 构造参数。 */
export interface DeliveryLedgerOptions {
  /** ndjson 落盘路径；缺省 = 纯内存模式。 */
  path?: string;
  /** fs 注入（测试 fake；缺省 node:fs）。 */
  fs?: LedgerFs;
  /** 注入时钟（默认 Date.now）。 */
  clock?: () => number;
  /**
   * 只落盘这些事实种类（缺省 = 全部落盘，既有行为不变）。AG-26 网关侧
   * 补账实例（gateway.ts）与壳层主实例共享同一 ndjson：主实例落 commit/deliver、
   * 网关侧只落 break——事实流水聚合不重复，内存视图各自完整（append-only
   * 事实 + 幂等 apply，重启 loadExisting 重放可复原全集）。
   */
  persistKinds?: readonly LedgerFactKind[];
  /** ndjson 单代轮转阈值字节；null = 关闭轮转（缺省 16MiB，超限 rename 到 <path>.1）。 */
  rotateBytes?: number | null;
}

/** 内存视图条目（status 语义见文件头）。 */
interface LedgerEntry {
  upstream: string | null;
  status: 'open' | 'delivered' | 'broken';
  /** 崩溃残余标（loadExisting 收尾时对仍 open 者打；此后 deliver/break 清除）。 */
  stale: boolean;
}

/** unattributed 分组占位（无 commit 在案事实的归属桶；非真实 upstream id）。 */
export const LEDGER_UNKNOWN_UPSTREAM = '(unknown)';

const defaultLedgerFs: LedgerFs = {
  existsSync: fsExistsSync,
  readFileSync: fsReadFileSync,
  appendFileSync: fsAppendFileSync,
  mkdirSync: fsMkdirSync,
};

/** 行机检：kind 合法 + id 非空串 + t 有限数（其余字段宽松）。 */
function isLedgerFact(v: unknown): v is LedgerFact {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o['kind'] !== 'commit' && o['kind'] !== 'deliver' && o['kind'] !== 'break') return false;
  if (typeof o['id'] !== 'string' || o['id'] === '') return false;
  if (typeof o['t'] !== 'number' || !Number.isFinite(o['t'])) return false;
  return true;
}

/**
 * DeliveryLedger — 三事实 append-only 交付台账（§29.4-4 字面规格）。
 *
 * 调用方协议（架构师接线，壳层事件桥）：
 *   1. 启动挂载 → loadExisting()：读旧账进内存视图 + 崩溃残余标 stale；
 *   2. admission admitted 桥 → commit(id, upstream)；
 *   3. usage 事件桥 → deliver(id)；left broken / PRIMITIVE_BROKEN 桥 →
 *      break(id, reason)；
 *   4. 运维/哨兵 → reconcileReport()（per-upstream 对账 + stale 候选集）。
 */
export class DeliveryLedger {
  private readonly pathOpt: string | null;
  private readonly fsys: LedgerFs;
  private readonly clockFn: () => number;
  private readonly persistKinds: ReadonlySet<LedgerFactKind> | null;
  private readonly rotateBytes: number | null;
  private readonly view = new Map<string, LedgerEntry>();

  private loadedFactsCount = 0;
  private parseErrorsCount = 0;
  private factsAppendedCount = 0;
  private writesCount = 0;
  private appendErrorsCount = 0;
  private duplicatesCount = 0;
  private unattributedCount = 0;
  private dirEnsured = false;

  constructor(opts: DeliveryLedgerOptions = {}) {
    this.pathOpt = typeof opts.path === 'string' && opts.path !== '' ? opts.path : null;
    this.fsys = opts.fs ?? defaultLedgerFs;
    this.clockFn = typeof opts.clock === 'function' ? opts.clock : Date.now;
    this.persistKinds = Array.isArray(opts.persistKinds) ? new Set(opts.persistKinds) : null;
    this.rotateBytes = opts.rotateBytes === null ? null : typeof opts.rotateBytes === 'number' && Number.isFinite(opts.rotateBytes) && opts.rotateBytes > 0 ? Math.floor(opts.rotateBytes) : LEDGER_ROTATE_BYTES;
  }

  /**
   * 读已有文件进内存视图（幂等：重复加载视图不漂移——事实应用是幂等的）。
   * path 缺省用构造 path；损坏行跳过计数（parseErrors），末尾凡仍 open 者
   * 打 stale 标。崩溃残余即「上游已计费但 dsh 没收到结果」候选集（§29.4-4）。
   */
  loadExisting(path?: string): void {
    const target = typeof path === 'string' && path !== '' ? path : this.pathOpt;
    if (target === null) return;
    let raw: string;
    try {
      if (!this.fsys.existsSync(target)) return;
      raw = this.fsys.readFileSync(target, 'utf8');
    } catch {
      this.parseErrorsCount++; // 读不动按损坏论处：空账起步不拒启
      return;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let fact: LedgerFact;
      try {
        fact = JSON.parse(trimmed) as LedgerFact;
      } catch {
        this.parseErrorsCount++;
        continue;
      }
      if (!isLedgerFact(fact)) {
        this.parseErrorsCount++;
        continue;
      }
      this.applyFact(fact, false);
      this.loadedFactsCount++;
    }
    // 收尾打标：仍 open 的即崩溃残余（此后真实 deliver/break 会清除标）。
    for (const e of this.view.values()) {
      if (e.status === 'open') e.stale = true;
    }
  }

  /** 事实一：准入放行（同 id 幂等——首次生效；空 upstream 防御归无主桶）。 */
  commit(id: string, upstream: string): void {
    if (this.view.has(id)) {
      this.duplicatesCount++;
      return;
    }
    const up = typeof upstream === 'string' && upstream !== '' ? upstream : LEDGER_UNKNOWN_UPSTREAM;
    const fact: LedgerFact = { kind: 'commit', id, t: this.clockFn(), upstream: up };
    this.applyFact(fact, true);
  }

  /** 事实二：结果交付 dsh（open/stale → delivered；已终态幂等吸收）。 */
  deliver(id: string): void {
    const e = this.view.get(id);
    if (e === undefined) {
      // 无 commit 在案：事实照落，归 unattributed（数据质量信号，§29.4-4 join 可解释）。
      const fact: LedgerFact = { kind: 'deliver', id, t: this.clockFn() };
      this.unattributedCount++;
      this.factsAppendedCount++;
      this.appendFact(fact);
      return;
    }
    if (e.status !== 'open') {
      this.duplicatesCount++; // 终态幂等：首次生效，重复不落行
      return;
    }
    const fact: LedgerFact = { kind: 'deliver', id, t: this.clockFn() };
    this.applyFact(fact, true);
  }

  /** 事实三：原语异常终止 / 离场无果（reason 结构化留痕）。 */
  break(id: string, reason: string): void {
    const e = this.view.get(id);
    if (e === undefined) {
      const fact: LedgerFact = { kind: 'break', id, t: this.clockFn(), reason };
      this.unattributedCount++;
      this.factsAppendedCount++;
      this.appendFact(fact);
      return;
    }
    if (e.status !== 'open') {
      this.duplicatesCount++;
      return;
    }
    const fact: LedgerFact = { kind: 'break', id, t: this.clockFn(), reason };
    this.applyFact(fact, true);
  }

  /**
   * 对账报告：按 commit 的 upstream 分组（committed = 名下 id 总数，
   * delivered/broken/stale 为其互斥子集）+ 全局合计（open = 在途未结局）。
   * 纯读不落盘不判定——「stale 是否真计费」由 usage join 判定，台账只标状态。
   */
  reconcileReport(): ReconcileReport {
    const perUpstream: Record<string, UpstreamLedgerView> = {};
    const totals: UpstreamLedgerView & { open: number } = {
      committed: 0,
      delivered: 0,
      broken: 0,
      stale: 0,
      open: 0,
    };
    const bump = (upstream: string): UpstreamLedgerView => {
      let v = perUpstream[upstream];
      if (v === undefined) {
        v = { committed: 0, delivered: 0, broken: 0, stale: 0 };
        perUpstream[upstream] = v;
      }
      return v;
    };
    for (const [id, e] of this.view) {
      const bucket = e.upstream === null ? bump(LEDGER_UNKNOWN_UPSTREAM) : bump(e.upstream);
      void id;
      bucket.committed++;
      totals.committed++;
      if (e.status === 'delivered') {
        bucket.delivered++;
        totals.delivered++;
      } else if (e.status === 'broken') {
        bucket.broken++;
        totals.broken++;
      } else if (e.stale) {
        bucket.stale++;
        totals.stale++;
      } else {
        totals.open++;
      }
    }
    return { perUpstream, totals };
  }

  /** 观测快照（计数面见 DeliveryLedgerSnapshot）。 */
  snapshot(): DeliveryLedgerSnapshot {
    let open = 0;
    let stale = 0;
    for (const e of this.view.values()) {
      if (e.status === 'open') {
        if (e.stale) stale++;
        else open++;
      }
    }
    return {
      path: this.pathOpt,
      tracked: this.view.size,
      open,
      stale,
      loadedFacts: this.loadedFactsCount,
      parseErrors: this.parseErrorsCount,
      factsAppended: this.factsAppendedCount,
      writes: this.writesCount,
      appendErrors: this.appendErrorsCount,
      duplicates: this.duplicatesCount,
      unattributed: this.unattributedCount,
    };
  }

  // ---------- 内部 ----------

  /**
   * 事实应用（内存视图先行）：commit 建档 open；deliver/break 终态化并清
   * stale 标；无主事实不建档只计数（unattributed）。落盘与计数由 persist 侧
   * 负责（applyToDisk=false 即 loadExisting 的纯视图重放路径）。
   */
  private applyFact(fact: LedgerFact, appendAfter: boolean): void {
    if (fact.kind === 'commit') {
      const upstream = typeof fact.upstream === 'string' && fact.upstream !== '' ? fact.upstream : LEDGER_UNKNOWN_UPSTREAM;
      this.view.set(fact.id, { upstream, status: 'open', stale: false });
      this.evictSettledIfNeeded(); // P3-6：视图有界（只逐终态，open/stale 不动）
    } else {
      const e = this.view.get(fact.id);
      if (e === undefined) {
        // P3-17：本分支只有 loadExisting 重放可达（deliver/break API 撞无主事实
        // 在各自入口内联计数+落盘，不经 applyFact）。无主事实已在事发 boot 计过
        // 一次 unattributed——重放（每次 boot 一次；persistKinds 补账实例只有
        // break 事实时无主率 100%）反复累加 = 跨 boot 重复计数、信号失真，跳过
        // 计数。事实流水照重放（视图/落盘面不变，join 可解释性不受影响）。
        return;
      }
      e.status = fact.kind === 'deliver' ? 'delivered' : 'broken';
      e.stale = false;
    }
    if (appendAfter) {
      this.factsAppendedCount++;
      this.appendFact(fact);
    }
  }

  /** 落盘一行 ndjson；失败计数不 throw（内存视图已先行，顺序保证一致）。 */
  private appendFact(fact: LedgerFact): void {
    const path = this.pathOpt;
    if (path === null) return; // 纯内存模式
    if (this.persistKinds !== null && !this.persistKinds.has(fact.kind)) return; // AG-26：部分事实落盘（补账实例只落 break）
    try {
      if (!this.dirEnsured) {
        this.fsys.mkdirSync(dirname(path), { recursive: true });
        this.dirEnsured = true;
      }
      this.rotateIfNeeded(path); // P3-6：追加前单代轮转（与 stats.ts AuditLog 同款形状，同步 fs）
      this.fsys.appendFileSync(path, JSON.stringify(fact) + '\n', 'utf8');
      this.writesCount++;
    } catch {
      this.appendErrorsCount++; // 磁盘病不炸记账热路径
    }
  }

  /**
   * 追加前轮转检查（P3-6 单代轮转，与 stats.ts AuditLog maybeRotate 同款形状，
   * 同步 fs）：文件超过 rotateBytes 时把现有文件 rename 为 `<path>.1`（旧 .1
   * 先删后改名 = 覆盖丢弃；Windows rename 不覆盖已存在目标）。
   * stat/rename/rm 三方法不在 LedgerFs 注入契约面（既有 fake 不携带，不动）：
   * 缺省 node:fs 走真实现；注入 fake 缺方法时轮转静默跳过（测试确定性优先，
   * append 照常继续）。
   */
  private rotateIfNeeded(path: string): void {
    if (this.rotateBytes === null) return;
    try {
      if (!this.fsys.existsSync(path)) return;
      const isDefaultFs = this.fsys === defaultLedgerFs;
      const fsAny = this.fsys as LedgerFs & Partial<Pick<typeof import('node:fs'), 'statSync' | 'renameSync' | 'rmSync'>>;
      const statSync = isDefaultFs ? fsStatSync : fsAny.statSync;
      const renameSync = isDefaultFs ? fsRenameSync : fsAny.renameSync;
      const rmSync = isDefaultFs ? fsRmSync : fsAny.rmSync;
      if (statSync === undefined || renameSync === undefined) return; // 注入 fake 无轮转面：跳过
      if (statSync(path).size <= this.rotateBytes) return;
      const rotated = `${path}.1`;
      if (rmSync !== undefined) {
        try { rmSync(rotated); } catch { /* 旧 .1 删除失败随 rename 再失败并入计数 */ }
      }
      renameSync(path, rotated);
      this.writesCount++; // 轮转成功也记一次有效写（观测面可见轮转发生过）
    } catch {
      this.appendErrorsCount++; // 轮转病不炸记账热路径
    }
  }

  /**
   * P3-6 视图上界：容量满时按插入序驱逐最旧的**终态**条目（delivered/broken
   * 已是对账结论，驱逐不丢在途候选集）；open/stale 保留。终态逐尽仍超容 =
   * 全是活账（防御性暂超），不硬逐。
   */
  private evictSettledIfNeeded(): void {
    while (this.view.size > LEDGER_VIEW_CAP) {
      let victim: string | null = null;
      for (const [k, e] of this.view) {
        if (e.status !== 'open') {
          victim = k;
          break; // Map 插入序 = 最旧优先
        }
      }
      if (victim === null) return; // 全是 open/stale：暂超容，不硬逐
      this.view.delete(victim);
    }
  }
}
