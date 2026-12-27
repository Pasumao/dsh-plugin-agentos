/**
 * execmem/registry.ts — 执行注册表（设计书 §5.2/§5.5/§6.5/§10.4 → P1）。
 *
 * 职责（§7.1「AgentOS 负责：执行注册表、任务树、并发上限、超时、取消传播和恢复」
 * 的 P1 子集——单级、无嵌套树遍历）：
 *   - 执行记录的创建（queued）、置运行（running）、结算（终态）与幂等守卫；
 *   - 重启对账（§10.4）：装载时非终态记录 → interrupted（不是失败也不能自动
 *     当成功；有副作用的任务必须由用户确认后重试——P1 任务只读，interrupted
 *     记录如实保留供核对）；
 *   - 根边界（§3.3.1 一个根）：记录按 rootSessionId 索引，跨根读取默认拒绝
 *     的校验面在读取方（P2 memory_read / 面板）落实，注册表提供 listByRoot；
 *   - 保有上限（maxRecords）：溢出淘汰最旧**终态**记录（运行中永不淘汰），
 *     淘汰响亮告警——防注册表无界增长，P2 保留策略（§6.9）再精化。
 *
 * §6.5 幂等键：settle 只接受当前 runId 且记录非终态时才落定——重复结算
 * （同一 runId 重试/重复等待）返回既有记录，不重复写、不产生重复记忆。
 *
 * 存储写出口经注入的持久化通道（逐记录原子；中断可能部分应用——重启对账收敛）。
 *
 * @module execmem/registry
 */
import { randomUUID } from 'node:crypto';
import { TERMINAL_STATUSES, type ExecutionRecord, type ExecStatus } from './types.js';
import type { ExecmemPersistence } from './persist.js';

/** 非终态集合（重启对账的判定面；与 §5.5 生命周期一致）。 */
const NON_TERMINAL: readonly ExecStatus[] = ['queued', 'running', 'waiting_child', 'settling'];

/** 注册表创建入参（create 的最小集；其余字段由引擎补全）。 */
export interface CreateExecutionInput {
  rootSessionId: string;
  parentExecutionId: string | null;
  purpose: string;
  originToolCallId: string | null;
  capabilities: ExecutionRecord['capabilities'];
  /** 任务单渲染文本的摘要锚（P1 不入记录全文——全文在子会话转录与任务单 prompt）。 */
  executionMode?: ExecutionRecord['executionMode'];
  /** 层级（P3：2 = L2 上下文继承会话；缺省 3 = L3 只读短会话）。 */
  level?: 2 | 3;
}

/** 结算补丁（引擎在记忆写入后调用；§6.5 顺序：先记忆节点后结算记录）。 */
export interface SettlePatch {
  status: ExecStatus;
  stopReason: string | null;
  outcomeNote: string | null;
  memoryId: string | null;
  memoryUnsealed: boolean;
}

/** 注册表运行态诊断（/agentos/status 披露面消费）。 */
export interface RegistryStats {
  total: number;
  byStatus: Partial<Record<ExecStatus, number>>;
  evicted: number;
}

/** 执行注册表（内存权威 + 持久化通道镜像；同步读、异步写不阻塞读面）。 */
export class ExecutionRegistry {
  private readonly records = new Map<string, ExecutionRecord>();
  private readonly byRoot = new Map<string, Set<string>>();
  /** P3-A[1]：原生会话编号 → 执行编号反查索引（markRunning/hydrate 登记）。
   *  用途：引擎的嵌套映射（byChildSession）是内存态——重启即空；陈旧/续跑的受管子会话
   *  调用若被误判为根会话会造成根污染（记忆写错根、并发计错域、句柄跨根不可达）。
   *  本索引随记录持久化重建，供 delegate() 在内存映射缺席时做持久化兜底解析。 */
  private readonly byNativeSession = new Map<string, string>();
  private evictedCount = 0;

  constructor(
    private readonly persist: ExecmemPersistence,
    private readonly maxRecords: number,
    private readonly log: (line: string) => void,
  ) {}

  /** 新执行编号（不透明、不可猜测；前缀供人读分类）。 */
  static newExecutionId(): string {
    return `exec-${randomUUID()}`;
  }

  /** 新运行编号（重试换 runId 不换 executionId，§5.2）。 */
  static newRunId(): string {
    return `run-${randomUUID()}`;
  }

  /**
   * 装载 hydrate + 重启对账（§10.4）：非终态 → interrupted（settledAt=now、
   * outcomeNote 如实说明对账来源）。对账写回走持久化通道（逐条）。
   * @returns 对账改写的记录数（status 披露用）。
   */
  hydrate(executions: readonly ExecutionRecord[]): number {
    let reconciled = 0;
    for (const rec of executions) {
      this.index(rec);
      // P3-A[1]：原生会话反查索引随装载重建（重启后陈旧子会话调用仍可识别）。
      if (rec.nativeSessionId !== null && rec.nativeSessionId !== '') {
        this.byNativeSession.set(rec.nativeSessionId, rec.executionId);
      }
      if (!NON_TERMINAL.includes(rec.status)) continue;
      const fixed: ExecutionRecord = {
        ...rec,
        status: 'interrupted',
        settledAt: Date.now(),
        outcomeNote: '宿主重启对账：运行中记录消失，标记 interrupted（不凭空写成成功，§10.4）',
      };
      this.records.set(rec.executionId, fixed);
      reconciled += 1;
      void this.persist.saveExecution(fixed);
    }
    if (reconciled > 0) this.log(`execmem boot reconcile: ${reconciled} 条非终态记录已标 interrupted`);
    // 修复批 C1：装载后补一次溢出淘汰——盘上记录数超 maxRecords 时重启即收敛
    // （否则内存态越限直到下次 create 才淘；持久侧剪枝仍归 P2 §6.9 保留策略）。
    this.evictOverflow();
    return reconciled;
  }

  private index(rec: ExecutionRecord): void {
    this.records.set(rec.executionId, rec);
    let set = this.byRoot.get(rec.rootSessionId);
    if (set === undefined) { set = new Set(); this.byRoot.set(rec.rootSessionId, set); }
    set.add(rec.executionId);
  }

  /** 创建执行记录（status=queued；落盘失败响亮忽略——内存权威不受阻）。 */
  create(input: CreateExecutionInput): ExecutionRecord {
    const now = Date.now();
    const level = input.level ?? 3;
    const rec: ExecutionRecord = {
      executionId: ExecutionRegistry.newExecutionId(),
      runId: ExecutionRegistry.newRunId(),
      rootSessionId: input.rootSessionId,
      parentExecutionId: input.parentExecutionId,
      level,
      nativeSessionId: null,
      nativeAgentId: null,
      originToolCallId: input.originToolCallId,
      taskKind: 'delegate',
      status: 'queued',
      capabilities: input.capabilities,
      purpose: input.purpose,
      createdAt: now,
      settledAt: null,
      memoryId: null,
      executionMode: input.executionMode ?? (level === 2 ? 'L2-fork' : 'L3-session'),
      stopReason: null,
      outcomeNote: null,
      memoryUnsealed: false,
    };
    this.index(rec);
    void this.persist.saveExecution(rec);
    this.evictOverflow();
    return rec;
  }

  /**
   * P3 生命周期迁移（§5.5）：running ↔ waiting_child——L2 派生子任务时置
   * waiting_child（「L2 正在等自己的 L3，不把等待误记为 executing」），子任务
   * 全部结算后回 running。只接受非终态间的这两态迁移，其余原样返回（守卫同
   * settle 口径：幂等、绝不炸）。
   */
  setStatus(executionId: string, status: 'running' | 'waiting_child'): ExecutionRecord | undefined {
    const rec = this.records.get(executionId);
    if (rec === undefined) return undefined;
    if (TERMINAL_STATUSES.includes(rec.status)) return rec;
    if (rec.status === status) return rec;
    const migrating = (rec.status === 'running' || rec.status === 'waiting_child');
    if (!migrating) {
      this.log(`execmem setStatus 拒绝：${executionId} 现态 ${rec.status} 不可迁移到 ${status}（queued 由 markRunning 接管）`);
      return rec;
    }
    const fixed: ExecutionRecord = { ...rec, status };
    this.records.set(executionId, fixed);
    void this.persist.saveExecution(fixed);
    return fixed;
  }

  /** 置运行（startActivation 成功后；补原生会话/Agent 编号）。 */
  markRunning(executionId: string, native: { nativeSessionId: string; nativeAgentId: string | null }): void {
    const rec = this.records.get(executionId);
    if (rec === undefined || rec.status !== 'queued') return;
    const fixed: ExecutionRecord = { ...rec, status: 'running', nativeSessionId: native.nativeSessionId, nativeAgentId: native.nativeAgentId };
    this.records.set(executionId, fixed);
    // P3-A[1]：原生会话反查登记（引擎嵌套映射的持久化兜底依据）。
    this.byNativeSession.set(native.nativeSessionId, executionId);
    void this.persist.saveExecution(fixed);
  }

  /** P3-A[1]：按原生会话编号反查执行记录（陈旧/受管子会话识别；缺席 → undefined）。 */
  findByNativeSession(nativeSessionId: string): ExecutionRecord | undefined {
    const executionId = this.byNativeSession.get(nativeSessionId);
    if (executionId === undefined) return undefined;
    return this.records.get(executionId);
  }

  get(executionId: string): ExecutionRecord | undefined {
    return this.records.get(executionId);
  }

  /** 根边界读取（§3.3.1；P2 memory_read/面板的校验基础）。 */
  listByRoot(rootSessionId: string): ExecutionRecord[] {
    const ids = this.byRoot.get(rootSessionId);
    if (ids === undefined) return [];
    const out: ExecutionRecord[] = [];
    for (const id of ids) {
      const rec = this.records.get(id);
      if (rec !== undefined) out.push(rec);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 根枚举（P4-B 面板全根列表模式消费；淘汰清空索引即无残键）。 */
  rootIds(): string[] {
    return Array.from(this.byRoot.keys());
  }

  /**
   * 结算（幂等键 = runId + 非终态守卫，§6.5）：已是终态或 runId 不符 → 原样返回
   * 既有记录（不重复写、不覆盖）；否则落终态并持久化。
   */
  settle(executionId: string, runId: string, patch: SettlePatch): ExecutionRecord | undefined {
    const rec = this.records.get(executionId);
    if (rec === undefined) return undefined;
    if (TERMINAL_STATUSES.includes(rec.status)) return rec;
    if (rec.runId !== runId) {
      this.log(`execmem settle 拒绝：executionId ${executionId} 的 runId 已换代（${rec.runId} ≠ ${runId}），不重复结算`);
      return rec;
    }
    if (!TERMINAL_STATUSES.includes(patch.status)) {
      this.log(`execmem settle 拒绝：patch.status=${patch.status} 非终态`);
      return rec;
    }
    const fixed: ExecutionRecord = {
      ...rec,
      status: patch.status,
      stopReason: patch.stopReason,
      outcomeNote: patch.outcomeNote,
      memoryId: patch.memoryId,
      memoryUnsealed: patch.memoryUnsealed,
      settledAt: Date.now(),
    };
    this.records.set(executionId, fixed);
    void this.persist.saveExecution(fixed);
    return fixed;
  }

  stats(): RegistryStats {
    const byStatus: Partial<Record<ExecStatus, number>> = {};
    for (const rec of this.records.values()) {
      byStatus[rec.status] = (byStatus[rec.status] ?? 0) + 1;
    }
    return { total: this.records.size, byStatus, evicted: this.evictedCount };
  }

  /** 全量记录快照（装载/测试/披露用；冻结副本语义——消费方不得就地修改）。 */
  all(): ExecutionRecord[] {
    return [...this.records.values()];
  }

  /** 保有上限淘汰：最旧终态记录先出（运行中永不淘汰）；淘汰响亮告警（每批一次）。 */
  private evictOverflow(): void {
    if (this.records.size <= this.maxRecords) return;
    const settled = this.all()
      .filter((r) => TERMINAL_STATUSES.includes(r.status))
      .sort((a, b) => (a.settledAt ?? a.createdAt) - (b.settledAt ?? b.createdAt));
    let overflow = this.records.size - this.maxRecords;
    const dropped: string[] = [];
    for (const rec of settled) {
      if (overflow <= 0) break;
      this.records.delete(rec.executionId);
      const set = this.byRoot.get(rec.rootSessionId);
      if (set !== undefined) {
        set.delete(rec.executionId);
        if (set.size === 0) this.byRoot.delete(rec.rootSessionId); // 空索引不留残键
      }
      // P3-A[1]：反查索引随记录淘汰清掉（不留指向已淘记录的残键）。
      if (rec.nativeSessionId !== null) {
        const mapped = this.byNativeSession.get(rec.nativeSessionId);
        if (mapped === rec.executionId) this.byNativeSession.delete(rec.nativeSessionId);
      }
      dropped.push(rec.executionId);
      overflow -= 1;
    }
    if (dropped.length > 0) {
      this.evictedCount += dropped.length;
      this.log(`execmem 注册表溢出淘汰 ${dropped.length} 条最旧终态记录（上限 ${this.maxRecords}；P2 保留策略 §6.9 再精化）`);
    }
  }
}