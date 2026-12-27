/**
 * execmem/memory.ts — M1 记忆目录（设计书 §6.1/§6.3/§6.5 → P1 子集）。
 *
 * P1 范围：M1 事件摘要节点的写入与按地址读取面（完整结论 + 关键证据列表 +
 * 直接子任务目录）。M2/M3 的消息级证据坐标、memory_search/memory_read 工具、
 * 修订与失效标记随 P2——本模块只把 P1 需要的字段如实落盘，坐标留 null 占位
 * （§6.3「不能只凭一个会话标题或数组下标认定原文」→ P1 证据坐标 = 会话级
 * sourceSessionId，消息级 seq 坐标 P2 接 sessionQuery.readEvent/traceEvent 后补）。
 *
 * 纪律对照：
 *   - §6.3 每个 memoryId 永久绑定创建它的 executionId（append 幂等键）；
 *   - §6.5 同一 runId 的结算使用幂等键，重试不能生成重复记忆——append 以
 *     originExecutionId 查重：同执行单元已有节点 → 原样返回（不新增、不覆盖）；
 *   - §6.5 结算后的记忆默认不可原地改写——P1 无修订入口（revision 恒 1）；
 *   - §3.3.1/§10.3 根边界：节点带 rootSessionId，listByRoot 供跨根拒绝校验；
 *   - §6.2 失败、取消和部分完成也必须留下节点（outcome 如实，summary 可为空串）。
 *
 * @module execmem/memory
 */
import { randomUUID } from 'node:crypto';
import type { EvidenceRef, ExecStatus, MemoryChildEntry, MemoryNode } from './types.js';
import type { ExecmemPersistence } from './persist.js';

/** 会话格式版本常量（v4 = 当前宿主格式；证据坐标的 capturedFormatVersion 用）。 */
export const SESSION_FORMAT_VERSION = 4;

/** append 入参（delegate 引擎结算管线消费）。 */
export interface AppendMemoryInput {
  rootSessionId: string;
  originExecutionId: string;
  parentMemoryId: string | null;
  /** 从根到来源节点的完整执行路径（单级 = [originExecutionId]；L2 内 L3 = [L2exec, L3exec]）。 */
  ancestorExecutionIds: readonly string[];
  /** 完整结论（子会话最终输出全文；胶囊是它的有界截断）。 */
  summary: string;
  outcome: ExecStatus;
  evidenceRefs: readonly EvidenceRef[];
  /** 关键词抽取源（purpose + task；P2 memory_search 消费）。 */
  keywordSource: string;
  settledAt: number;
  /** P3 嵌套：本节点是某父执行的子任务（L2 内派 L3）——父节点已存在则立即互链，
   *  父未结算则登记 pendingChildren，父落定时回填 parentMemoryId + childrenIndex（§6.4）。 */
  childOf?: { parentExecutionId: string; purpose: string };
}

/** append 结果：节点 + 是否新建（false = 幂等命中既有节点）+ 是否持久封存（§6.5）。 */
export interface AppendResult {
  readonly node: MemoryNode;
  readonly created: boolean;
  /** 记忆节点是否到达持久通道（false = 未封存：胶囊如实标注，结算记录保留可重试）。 */
  readonly durable: boolean;
}

/**
 * 关键词抽取（P2 搜索索引的 P1 写入面；纯函数、有界）：
 * ASCII 词（≥2 字符、小写）+ CJK 二元组；去重、保序、上限 64 个。
 * 零依赖不用分词库——精确匹配搜索（§6.3「本地精确搜索」）够用，向量排序器是 P5 候选。
 */
export function extractKeywords(text: string, cap = 64): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (w: string): void => {
    if (seen.has(w) || out.length >= cap) return;
    seen.add(w);
    out.push(w);
  };
  for (const m of text.toLowerCase().matchAll(/[a-z0-9_]{2,}/g)) push(m[0]);
  // 修复批 R4 Nit：删冗余 cjk 守卫（原 match 仅作 null 判断随即重匹配，死计算）。
  const chars = text.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of chars) {
    for (let i = 0; i + 1 < run.length && out.length < cap; i += 1) push(run.slice(i, i + 2));
  }
  return out;
}

/** M1 记忆库（内存权威 + 持久化通道镜像；与注册表同哲学）。 */
export class MemoryStore {
  private readonly nodes = new Map<string, MemoryNode>();
  private readonly byRoot = new Map<string, Set<string>>();
  private readonly byExecution = new Map<string, string>();
  /** 逐节点持久状态（修复批 B[2]：幂等命中必须回如实 durable——首写未封存的节点
   *  重试命中不得谎报已封存；装载节点来自持久通道，恒 true）。 */
  private readonly durableById = new Map<string, boolean>();
  /** P3 嵌套：父执行编号 → 已结算待链接的子记忆条目（子先于父结算的窗口；
   *  父落定时回填；hydrate 从 ancestorExecutionIds 重建——重启不断链）。 */
  private readonly pendingChildren = new Map<string, { memoryId: string; purpose: string }[]>();
  private evictedCount = 0;

  constructor(
    private readonly persist: ExecmemPersistence,
    private readonly maxNodes: number,
    private readonly log: (line: string) => void,
  ) {}

  /** 新记忆地址（§6.3 不透明、不可猜测）。 */
  static newMemoryId(): string {
    return `mem-${randomUUID()}`;
  }

  /** 装载 hydrate（只读装载，无对账改写——记忆节点无运行态语义；P3 起附嵌套链接重建）。 */
  hydrate(nodes: readonly MemoryNode[]): void {
    for (const node of nodes) {
      this.nodes.set(node.memoryId, node);
      this.durableById.set(node.memoryId, true);
      this.byExecution.set(node.originExecutionId, node.memoryId);
      let set = this.byRoot.get(node.rootSessionId);
      if (set === undefined) { set = new Set(); this.byRoot.set(node.rootSessionId, set); }
      set.add(node.memoryId);
    }
    // P3 嵌套链接重建（ancestorExecutionIds 倒数第二 = 父执行编号；purpose 取 originPurpose）：
    // 父节点在场 → 立即互链；不在场 → pendingChildren（父装载后落定时回填）。重启不断链。
    for (const node of nodes) {
      const anc = node.ancestorExecutionIds;
      if (anc.length < 2) continue;
      const parentExecId = anc[anc.length - 2] ?? '';
      const parentMemId = this.byExecution.get(parentExecId);
      const parentNode = parentMemId !== undefined ? this.nodes.get(parentMemId) : undefined;
      if (parentNode !== undefined) {
        this.wireChild(parentNode, node, node.originPurpose ?? '', false);
      } else {
        const list = this.pendingChildren.get(parentExecId) ?? [];
        if (!list.some((p) => p.memoryId === node.memoryId)) {
          list.push({ memoryId: node.memoryId, purpose: node.originPurpose ?? '' });
        }
        this.pendingChildren.set(parentExecId, list);
      }
    }
    // 修复批 C1：装载后补一次溢出淘汰（盘上超限时重启即收敛；持久侧剪枝归 P2 §6.9）。
    this.evictOverflow();
  }

  /**
   * 写入 M1 节点（幂等键 = originExecutionId，§6.5）。
   * 同执行单元已有节点 → 原样返回既有节点（created=false，durable 按既有节点如实），
   * 不生成重复记忆。新节点等待持久化落定后返回 durable（§6.5 未封存判定消费）。
   */
  async append(input: AppendMemoryInput): Promise<AppendResult> {
    const existingId = this.byExecution.get(input.originExecutionId);
    if (existingId !== undefined) {
      const existing = this.nodes.get(existingId);
      if (existing !== undefined) {
        // 修复批 B[2]：幂等命中回如实持久状态（首写失败未封存 → false，§6.5 不谎报）。
        return { node: existing, created: false, durable: this.durableById.get(existingId) ?? true };
      }
    }
    const node: MemoryNode = {
      memoryId: MemoryStore.newMemoryId(),
      revision: 1,
      rootSessionId: input.rootSessionId,
      originExecutionId: input.originExecutionId,
      parentMemoryId: input.parentMemoryId,
      ancestorExecutionIds: [...input.ancestorExecutionIds],
      summary: input.summary,
      outcome: input.outcome,
      evidenceRefs: [...input.evidenceRefs],
      childrenIndex: [],
      keywords: extractKeywords(input.keywordSource),
      ...(input.childOf !== undefined ? { originPurpose: input.childOf.purpose } : {}),
      createdAt: Date.now(),
      settledAt: input.settledAt,
      integrity: { state: 'unverified', checkedAt: null },
    };
    this.nodes.set(node.memoryId, node);
    this.byExecution.set(node.originExecutionId, node.memoryId);
    let set = this.byRoot.get(node.rootSessionId);
    if (set === undefined) { set = new Set(); this.byRoot.set(node.rootSessionId, set); }
    set.add(node.memoryId);
    // 修复批 P3-A[2]：持久化通道拒绝/抛错都按「未封存」处理——接线照走（内存权威
    // 不受阻，§6.5 任务答案不丢；durable=false 由胶囊如实标注）。
    let durable = false;
    try {
      durable = await this.persist.saveMemory(node);
    } catch { /* 通道故障——未封存语义同上 */ }
    this.durableById.set(node.memoryId, durable);

    // ---- P3 嵌套链接（§6.4 向上汇总不丢来源）----
    // ① 本节点是子任务：父节点已存在 → 立即互链；父未结算 → 登记 pending（父落定时回填）。
    if (input.childOf !== undefined) {
      const parentMemId = this.byExecution.get(input.childOf.parentExecutionId);
      const parentNode = parentMemId !== undefined ? this.nodes.get(parentMemId) : undefined;
      if (parentNode !== undefined) {
        this.wireChild(parentNode, node, input.childOf.purpose, true);
      } else {
        const list = this.pendingChildren.get(input.childOf.parentExecutionId) ?? [];
        list.push({ memoryId: node.memoryId, purpose: input.childOf.purpose });
        this.pendingChildren.set(input.childOf.parentExecutionId, list);
      }
    }
    // ② 本节点是父执行落定：pending 子条目全部回填（childrenIndex + parentMemoryId）。
    const pending = this.pendingChildren.get(input.originExecutionId);
    if (pending !== undefined && pending.length > 0) {
      this.pendingChildren.delete(input.originExecutionId);
      const entries: MemoryChildEntry[] = [];
      for (const p of pending) {
        const child = this.nodes.get(p.memoryId);
        if (child === undefined) continue; // 子已被淘汰（溢出）——不留悬空链接
        const fixedChild: MemoryNode = { ...child, parentMemoryId: node.memoryId };
        this.nodes.set(p.memoryId, fixedChild);
        void this.persist.saveMemory(fixedChild);
        entries.push({ memoryId: child.memoryId, executionId: child.originExecutionId, status: child.outcome, purpose: p.purpose });
      }
      if (entries.length > 0) {
        const fixedParent: MemoryNode = { ...node, childrenIndex: [...node.childrenIndex, ...entries] };
        this.nodes.set(node.memoryId, fixedParent);
        void this.persist.saveMemory(fixedParent);
      }
    }

    this.evictOverflow();
    const finalNode = this.nodes.get(node.memoryId) ?? node;
    return { node: finalNode, created: true, durable };
  }

  /** P3 互链（幂等：同子重复链接不重入 childrenIndex；只补链接不改摘要语义，§6.5）。
   *  修复批 P3-A[3]：`persist=false` 供 hydrate 用——装载节点的回填只进内存，不回写
   *  盘上（防「父被淘汰后子重载、hydrate 重写子盘上副本」在秩合并下造成语义回归；
   *  父后续落定时由 append 回填路径正常持久化）。 */
  private wireChild(parent: MemoryNode, child: MemoryNode, purpose: string, persist: boolean): void {
    if (child.parentMemoryId !== parent.memoryId) {
      const fixedChild: MemoryNode = { ...child, parentMemoryId: parent.memoryId };
      this.nodes.set(child.memoryId, fixedChild);
      if (persist) void this.persist.saveMemory(fixedChild);
    }
    if (parent.childrenIndex.some((e) => e.memoryId === child.memoryId)) return;
    const entry: MemoryChildEntry = {
      memoryId: child.memoryId,
      executionId: child.originExecutionId,
      status: child.outcome,
      purpose,
    };
    const liveParent = this.nodes.get(parent.memoryId) ?? parent;
    const fixedParent: MemoryNode = { ...liveParent, childrenIndex: [...liveParent.childrenIndex, entry] };
    this.nodes.set(parent.memoryId, fixedParent);
    if (persist) void this.persist.saveMemory(fixedParent);
  }

  get(memoryId: string): MemoryNode | undefined {
    return this.nodes.get(memoryId);
  }

  /**
   * 证据完整性标记更新（§6.9「原文过期后摘要可保留，但 integrity 必须变为证据
   * 已失效」的懒核对落点；P2-B memory_read transcript 档消费）。
   * 返回 = 是否到达持久通道（未到达时内存态仍已更新——诚实优先，响亮告警在通道内）。
   */
  async setIntegrity(memoryId: string, state: MemoryNode['integrity']['state']): Promise<boolean> {
    const node = this.nodes.get(memoryId);
    if (node === undefined) return false;
    const fixed: MemoryNode = { ...node, integrity: { state, checkedAt: Date.now() } };
    this.nodes.set(memoryId, fixed);
    // 修复批 P3-A[2]：通道故障不向调用方抛（内存态已更新，持久如实报 false）。
    try {
      return await this.persist.saveMemory(fixed);
    } catch {
      return false;
    }
  }

  /** 根边界读取（§10.3 跨根拒绝的校验基础；P2 memory_read 消费）。 */
  listByRoot(rootSessionId: string): MemoryNode[] {
    const ids = this.byRoot.get(rootSessionId);
    if (ids === undefined) return [];
    const out: MemoryNode[] = [];
    for (const id of ids) {
      const node = this.nodes.get(id);
      if (node !== undefined) out.push(node);
    }
    return out.sort((a, b) => (a.settledAt ?? a.createdAt) - (b.settledAt ?? b.createdAt));
  }

  /** 根枚举（P4-B 面板全根列表模式消费；淘汰清空索引即无残键）。 */
  rootIds(): string[] {
    return Array.from(this.byRoot.keys());
  }

  /**
   * P2 记忆搜索（memory_search 消费，设计书 §6.7/§13 P2「在当前任务树内找记忆地址」）：
   * 根内按关键词/状态过滤、最新优先、有界返回。匹配 = 查询词命中节点 keywords 集合，
   * 或 summary 小写子串包含（CJK 友好）；无 query = 仅按状态/时间列最近。
   * 只回地址与轻信息（全文由 memory_read 按地址取），搜索面保持轻量。
   */
  search(rootSessionId: string, opts: { query?: string; status?: ExecStatus; limit?: number } = {}): MemoryNode[] {
    // 修复批 P2-A[5]：limit 口径一致——非有限/非正/非数 → 缺省 20；正数钳制 [1,100]。
    const rawLimit = opts.limit;
    const limit = (typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1)
      ? Math.min(Math.trunc(rawLimit), 100) : 20;
    let nodes = this.listByRoot(rootSessionId);
    if (opts.status !== undefined) nodes = nodes.filter((n) => n.outcome === opts.status);
    const query = opts.query?.trim();
    if (query !== undefined && query !== '') {
      const terms = extractKeywords(query);
      const qLower = query.toLowerCase();
      nodes = nodes.filter((n) => {
        const lower = n.summary.toLowerCase();
        // ① 查询词命中节点关键词集；② 查询词命中摘要子串；③ 原始查询整串子串回退
        // （修复批 P2-A[2]：单字符 CJK 等 extractKeywords 产不出词的情形，搜回兜底）。
        if (terms.some((t) => n.keywords.includes(t))) return true;
        if (terms.some((t) => lower.includes(t))) return true;
        return lower.includes(qLower);
      });
    }
    return nodes
      .sort((a, b) => (b.settledAt ?? b.createdAt) - (a.settledAt ?? a.createdAt))
      .slice(0, limit);
  }

  stats(): { total: number; evicted: number } {
    return { total: this.nodes.size, evicted: this.evictedCount };
  }

  /** 全量节点快照（披露/测试用）。 */
  all(): MemoryNode[] {
    return [...this.nodes.values()];
  }

  /** 保有上限淘汰：最旧已结算节点先出（与注册表 maxRecords 同值同批日志口径）。 */
  private evictOverflow(): void {
    if (this.nodes.size <= this.maxNodes) return;
    const settled = this.all()
      .sort((a, b) => (a.settledAt ?? a.createdAt) - (b.settledAt ?? b.createdAt));
    let overflow = this.nodes.size - this.maxNodes;
    let dropped = 0;
    for (const node of settled) {
      if (overflow <= 0) break;
      this.nodes.delete(node.memoryId);
      this.byExecution.delete(node.originExecutionId);
      this.durableById.delete(node.memoryId);
      const set = this.byRoot.get(node.rootSessionId);
      if (set !== undefined) {
        set.delete(node.memoryId);
        if (set.size === 0) this.byRoot.delete(node.rootSessionId); // 空索引不留残键
      }
      // P3：被淘汰节点的 pending 登记清掉（不留悬空引用；父侧 childrenIndex 的悬空条目
      // 无害——memory_read 按地址取会如实 NOT_FOUND）。
      for (const [pid, list] of this.pendingChildren) {
        const next = list.filter((p) => p.memoryId !== node.memoryId);
        if (next.length === 0) this.pendingChildren.delete(pid);
        else this.pendingChildren.set(pid, next);
      }
      overflow -= 1;
      dropped += 1;
    }
    if (dropped > 0) {
      this.evictedCount += dropped;
      this.log(`execmem 记忆库溢出淘汰 ${dropped} 个最旧节点（上限 ${this.maxNodes}）`);
    }
  }
}