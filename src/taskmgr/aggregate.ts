/**
 * taskmgr/aggregate.ts — 六源聚合（设计书 §10.1 数据源 → §10.2 TaskSnapshot）。
 *
 * 条款 ↔ 契约对照（DESIGN §10.1/§10.2/F5）：
 *   六源注入面    sessions / schedulerStats / consoleJobs / memStat / recentTokens
 *                 （types.ts TaskSources；壳层从 dsh ctx + 网关 stats 组装，本层零 dsh）。
 *   分档行生成    session 档 = sessions 种子逐行（F5 头档，中断按钮客户端按
 *                 identityClass 决定渲染——wire 不吞按钮）；prefix / route 档 =
 *                 schedulerStats.identities 键生成（pfx:/route: 前缀键，status=
 *                 'running'，中断按钮隐藏而非点了报错）。
 *   在途/排队     identities 有该行键 → 用 identities 值；否则该行 0。
 *                 totals 兜底：identities 缺席时按 upstreams busy/queues 合计
 *                 回填（网关旧形状不炸）；slot {used,cap} = Σbusy / Σsem.current。
 *   console 并入  console job 计入归属会话行的 inFlight（本地资源不占 LLM slot、
 *                 不进 slot 条，但任务管理器必须可见——§10.1 数据源表；queued 态
 *                 也并入在途列：可见性优先，行不丢）。
 *   mem 回填      memStat.sessions[sessionId].bytes → session 行 mem 列；其他档 0。
 *   最近 token    recentTokens 按 identityKey（行键同形）优先，sessions 种子的
 *                 lastTokens 兜底。
 *   红灯          调用方传入未过期 RedEntry[]（RedLightBoard.list 产出），原样
 *                 挂 snapshot.reds——红灯与行是两个数组，join 由客户端按行键做。
 *   确定性排序    session 档在前（按 name，再 key 决胜），prefix / route 档排后
 *                 （各自按 name）；seq/ts 由调用方给（seq 单调由 publisher 管）。
 *
 * 纯聚合无副作用：sources 全部异步/同步读取后一次性合帧，不做任何缓存。
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */
import type {
  RedEntry,
  SchedulerStatsSeed,
  TaskRow,
  TaskSnapshot,
  TaskSources,
  TaskIdentityClass,
} from './types.js';

/** 聚合选项（帧序号 + 注入时钟——seq 单调由 publisher 保证）。 */
export interface AggregateOptions {
  /** 本帧 seq（publisher 分配）。 */
  seq: number;
  /** 注入时钟（快照 ts；缺省 Date.now）。 */
  now?: () => number;
}

/** 空 totals（网关未起 / 无源时的全零视图）。 */
function emptyTotals(): TaskSnapshot['totals'] {
  return { inFlight: 0, queued: 0, slotUsed: 0, slotCap: 0, queues: { high: 0, normal: 0, batch: 0 }, upstreams: [] };
}

/** identities 键 → 身份档映射（pfx: → prefix、route: → route，其余非 sess 键忽略）。 */
function identityClassOf(key: string): TaskIdentityClass | null {
  if (key.startsWith('pfx:')) return 'prefix';
  if (key.startsWith('route:')) return 'route';
  return null; // sess: 键归 session 档行消费，不在此生成行
}

/** 稳定排序比较：name 升序，key 决胜（确定性——同 name 不抖动）。 */
function byNameThenKey(a: TaskRow, b: TaskRow): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.key !== b.key) return a.key < b.key ? -1 : 1;
  return 0;
}

/**
 * 六源聚合：TaskSources + 未过期红灯 → 全量 TaskSnapshot（一帧）。
 * sources.schedulerStats() 返回 null = 网关未起：slot/在途/排队按 0 处理不报错
 * （§10.1「网关未起不炸」口径），session/console/mem 各源照常成行。
 */
export async function aggregateSnapshot(
  sources: TaskSources,
  reds: readonly RedEntry[],
  opts: AggregateOptions,
): Promise<TaskSnapshot> {
  const now = opts.now ?? Date.now;
  const [sessions, stats] = await Promise.all([
    sources.sessions().catch(() => []),
    sources.schedulerStats().catch(() => null),
  ]);
  const consoleJobs = sources.consoleJobs();
  const mem = sources.memStat();
  const tokens = sources.recentTokens();

  // ---- 池级合计（slot 条与 totals 兜底的唯一来源；stats=null 全零） ----
  let slotUsed = 0;
  let slotCap = 0;
  let upstreamQueued = 0;
  const queuesTotal = { high: 0, normal: 0, batch: 0 };
  const upstreamViews: TaskSnapshot['totals']['upstreams'] = [];
  // v0.16.0 additive：区间峰值 Σ（宿主秒桶环形近 ≤3s max，消 1Hz 点采样混叠）
  let queuesPeakTotal = 0;
  let pressurePeakTotal = 0;
  // v0.16.0 additive：usage 两列 Σ（生成/输入拆分——面板 tok/s 口径修正）与
  // 生成速率 EMA 的 busy 加权平均（per-slot 值；busy=0 的 upstream 不加权）
  let outputTokensTotal: number | undefined;
  let inputTokensTotal: number | undefined;
  let estWeighted = 0;
  let estBusy = 0;
  let estSampledAt = 0;
  const upstreams = stats?.upstreams ?? {};
  for (const id of Object.keys(upstreams)) {
    const u = upstreams[id];
    if (!u) continue;
    const q = {
      high: u.queues?.high ?? 0,
      normal: u.queues?.normal ?? 0,
      batch: u.queues?.batch ?? 0,
    };
    slotUsed += u.busy;
    slotCap += u.sem?.current ?? 0;
    upstreamQueued += q.high + q.normal + q.batch;
    queuesTotal.high += q.high;
    queuesTotal.normal += q.normal;
    queuesTotal.batch += q.batch;
    if (typeof u.queuesPeak === 'number') queuesPeakTotal += u.queuesPeak;
    if (typeof u.pressurePeak === 'number') pressurePeakTotal += u.pressurePeak;
    if (u.usage !== undefined) {
      outputTokensTotal = (outputTokensTotal ?? 0) + u.usage.outputTokens;
      inputTokensTotal = (inputTokensTotal ?? 0) + u.usage.inputTokens;
    }
    if (typeof u.estOutputTokPerSecPerSlot === 'number' && u.estOutputTokPerSecPerSlot > 0 && u.busy > 0) {
      estWeighted += u.estOutputTokPerSecPerSlot * u.busy;
      estBusy += u.busy;
    }
    if (typeof u.estOutputTokSampledAt === 'number' && u.estOutputTokSampledAt > estSampledAt) {
      estSampledAt = u.estOutputTokSampledAt;
    }
    // v0.13.0 additive：per-upstream 容量视图（客户端通道矩阵按 upstream 分组）
    upstreamViews.push({ id, busy: u.busy, sem: u.sem?.current ?? 0, queues: q });
  }
  const identities = stats?.identities ?? null;
  const identityOf = (key: string): { inFlight: number; queued: number } | null =>
    identities ? identities[key] ?? null : null;

  // ---- token 视图（identityKey → 最近 usage 合计；行键与网关身份键同形） ----
  const tokenMap = new Map<string, number>();
  for (const t of tokens) {
    if (typeof t?.identityKey === 'string') tokenMap.set(t.identityKey, t.tokens);
  }
  // v0.13.0 additive：身份累计 token（壳层归一化 stats 带出；客户端按帧差分算 tok/s）
  const cumulativeTokens = stats?.identityTokens ?? null;
  const cumulativeOf = (key: string): number | null => {
    const v = cumulativeTokens?.[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  };
  // v0.16.0 additive：身份累计**生成** token（output 列；精确台账行才拆得动，
  // 归因估读行只有 input+output 合计——不拆，客户端回退合计口径）
  const cumulativeTokensOut = stats?.identityTokensOut ?? null;
  const cumulativeOutOf = (key: string): number | null => {
    const v = cumulativeTokensOut?.[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  };
  // v0.14.2 additive：会话级归因（identity 键空间 sess:/pfx: 不相交时的插件层
  // 启发式分摊——精确台账优先，缺席才回退；估读行带 tokensEst/tokensShared 标记）
  const attributed = sources.attributedTokens?.() ?? null;
  const attributedShared = attributed?.sharedSessionIds ?? null;
  const attributedOf = (sessionId: string): { tokens: number; est: boolean; shared: boolean } | null => {
    const v = attributed?.cumulative?.[sessionId];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
    return { tokens: v, est: true, shared: attributedShared?.has(sessionId) === true };
  };

  const rows: TaskRow[] = [];

  // ---- session 档行（F5 头档：sessions 种子逐行，种子即 session 档） ----
  for (const seed of sessions) {
    if (!seed || typeof seed.sessionId !== 'string') continue;
    const key = `sess:${seed.sessionId}`;
    const ident = identityOf(key);
    const memCell = mem?.sessions?.[seed.sessionId] ?? null;
    const memBytes = memCell?.bytes ?? 0;
    // P3-18：行级分母 = 该会话所属池自身的 limit（此前恒 Σ各池 limit——多池时
    // 行级占用率被稀释；单池 = 本池 limit，行为不变）。
    const memLimitBytes = memCell?.limitBytes ?? (mem ? mem.poolLimitBytes : 0);
    const token = tokenMap.get(key) ?? (typeof seed.lastTokens === 'number' ? seed.lastTokens : null);
    rows.push({
      key,
      identityClass: 'session',
      sessionId: seed.sessionId,
      name: String(seed.name ?? seed.sessionId),
      title: typeof seed.title === 'string' && seed.title !== '' ? seed.title : null,
      workspace: typeof seed.workspace === 'string' && seed.workspace !== '' ? seed.workspace : null,
      status: seed.status,
      parentSessionId: seed.parentSessionId ?? null,
      children: seed.children ?? 0,
      inFlight: ident?.inFlight ?? 0,
      queued: ident?.queued ?? 0,
      slot: { used: slotUsed, cap: slotCap },
      mem: { bytes: memBytes, limitBytes: memLimitBytes },
      lastTokens: token,
      // 精确台账（sess: 身份）优先；缺席回退 v0.14.2 归因值（估读——带标记，
      // 客户端速率引擎照常按 tokensTotal 差分得 tok/s）。v0.16.0：精确路径
      // 同步拆出 tokensOutputTotal（生成口径；归因路径无 output 拆分不挂）。
      ...(cumulativeOf(key) !== null
        ? {
            tokensTotal: cumulativeOf(key),
            ...(cumulativeOutOf(key) !== null ? { tokensOutputTotal: cumulativeOutOf(key) } : {}),
          }
        : (() => {
            const a = attributedOf(seed.sessionId);
            if (a === null) return { tokensTotal: null };
            const est: { tokensEst?: true; tokensShared?: true } = { tokensEst: true };
            if (a.shared) est.tokensShared = true;
            return { tokensTotal: a.tokens, ...est };
          })()),
      // 种子无 live 标志（wire 行要填）：ghost 状态即「已结束未归档」→ live=false
      live: seed.status !== 'ghost',
    });
  }

  // ---- v0.14.2 在途归因（插件层，与 token 归因同构）：通道矩阵变绿的接线面 ----
  // 根因三（identity 键 sess:/pfx: 不相交）使会话行 inFlight 恒 0 ⇒ 客户端
  // planCores 候选恒空 ⇒ 核心永不变绿（slotUsed 本身是对的）。规则：精确
  // sess: 身份的 inFlight 先占位，剩余 slot busy（Σbusy − 精确占位）按稳定序
  // 轮询分给 running 且无精确身份的会话行，每轮 +1 至耗尽——分到的行标
  // inFlightEst（客户端「在途≈」估读），Σ恒不超真实 busy。
  {
    let exactClaimed = 0;
    if (identities) {
      for (const [k, v] of Object.entries(identities)) {
        if (k.startsWith('sess:')) exactClaimed += v?.inFlight ?? 0;
      }
    }
    let pool = Math.max(0, slotUsed - exactClaimed);
    if (pool > 0) {
      const cands = rows
        .filter((r) => r.identityClass === 'session' && r.status === 'running' && identityOf(r.key) === null)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)); // 稳定序（seed 序不定，差分指纹要确定）
      while (pool > 0 && cands.length > 0) {
        for (const r of cands) {
          if (pool <= 0) break;
          r.inFlight += 1;
          r.inFlightEst = true;
          pool -= 1;
        }
      }
    }
  }

  // ---- console 并入（本地资源不占 slot：只加在途列，slot 条不动） ----
  const rowBySession = new Map<string, TaskRow>();
  for (const r of rows) {
    if (r.sessionId !== null) rowBySession.set(r.sessionId, r);
  }
  for (const job of consoleJobs) {
    if (!job || typeof job.sessionId !== 'string') continue;
    const row = rowBySession.get(job.sessionId);
    if (!row) continue; // console 种子只并入既有会话行，不造行
    row.inFlight += 1;
  }

  // ---- prefix / route 档行（identities 键生成；无 identities 则无该档行） ----
  const extraRows: TaskRow[] = [];
  if (identities) {
    for (const key of Object.keys(identities)) {
      const klass = identityClassOf(key);
      if (klass === null) continue;
      const ident = identities[key];
      if (!ident) continue;
      extraRows.push({
        key,
        identityClass: klass,
        sessionId: null,
        name: key.slice(klass === 'prefix' ? 'pfx:'.length : 'route:'.length) || key,
        title: null,
        workspace: null,
        status: 'running',
        parentSessionId: null,
        children: 0,
        inFlight: ident.inFlight ?? 0,
        queued: ident.queued ?? 0,
        slot: { used: slotUsed, cap: slotCap },
        mem: { bytes: 0, limitBytes: 0 },
        lastTokens: tokenMap.get(key) ?? null,
        tokensTotal: cumulativeOf(key),
        ...(cumulativeOutOf(key) !== null ? { tokensOutputTotal: cumulativeOutOf(key) } : {}),
        live: true,
      });
    }
  }

  // ---- 确定性排序：session 档在前按 name，prefix / route 档排后各自按 name ----
  const tierOf = (r: TaskRow): number => (r.identityClass === 'session' ? 0 : r.identityClass === 'prefix' ? 1 : 2);
  rows.sort((a, b) => tierOf(a) - tierOf(b) || byNameThenKey(a, b));
  extraRows.sort((a, b) => tierOf(a) - tierOf(b) || byNameThenKey(a, b));

  // ---- totals：在途/排队有 identities 按行合计，否则 upstreams busy/queues 兜底 ----
  // v0.16.0 additive 扩展（两分支同构）：queuesPeak/pressurePeak（区间峰值 Σ）、
  // outputTokensTotal/inputTokensTotal（usage 两列 Σ，全池无 usage 数据则缺席）、
  // estOutputTokPerSecPerSlot（EMA busy 加权平均；无 busy 加权样本则缺席）与
  // estOutputTokSampledAt（max 喂样时刻，客户端新鲜度判定）。
  let totals = emptyTotals();
  const totalsExtra = (): Partial<TaskSnapshot['totals']> => ({
    ...(queuesPeakTotal > 0 ? { queuesPeak: queuesPeakTotal } : {}),
    ...(pressurePeakTotal > 0 ? { pressurePeak: pressurePeakTotal } : {}),
    ...(outputTokensTotal !== undefined ? { outputTokensTotal } : {}),
    ...(inputTokensTotal !== undefined ? { inputTokensTotal } : {}),
    ...(estBusy > 0 ? { estOutputTokPerSecPerSlot: estWeighted / estBusy } : {}),
    ...(estSampledAt > 0 ? { estOutputTokSampledAt: estSampledAt } : {}),
  });
  if (stats) {
    if (identities) {
      let inFlight = 0;
      let queued = 0;
      for (const r of rows) {
        inFlight += r.inFlight;
        queued += r.queued;
      }
      for (const r of extraRows) {
        inFlight += r.inFlight;
        queued += r.queued;
      }
      totals = { inFlight, queued, slotUsed, slotCap, queues: queuesTotal, upstreams: upstreamViews, ...totalsExtra() };
    } else {
      totals = { inFlight: slotUsed, queued: upstreamQueued, slotUsed, slotCap, queues: queuesTotal, upstreams: upstreamViews, ...totalsExtra() };
    }
  }

  return {
    seq: opts.seq,
    ts: now(),
    full: true,
    rows: [...rows, ...extraRows],
    reds: reds.map((e) => ({ ...e })),
    totals,
  };
}
