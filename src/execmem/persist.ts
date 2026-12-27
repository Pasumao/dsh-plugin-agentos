/**
 * execmem/persist.ts — 执行记录与记忆节点的持久化通道（设计书 §6.5/§7.4）。
 *
 * §7.4：「storageDomain 是执行记录、跨会话记忆目录和回投箱的权威存储」——
 * 本模块按仓库既有 state-storage.ts 同款双通道模式落地：
 *   - storage 在场（领域已打开）→ 领域写链为权威（逐记录 put，官方托管串行化），
 *     **同时镜像写自写文件**（新子系统无历史包袱，镜像只为「宿主日后撤掉 storage
 *     服务时回退读到的仍是新鲜数据」的保守口径）；
 *   - storage 缺席/打开失败 → 完全走自写文件通道（<logDir>/agentos-execmem.json，
 *     temp+rename 原子写）；logDir 未配置 = 纯内存（重启即忘，如实 stderr 披露）；
 *   - 领域写被拒 → 当条回落文件镜像 + 响亮告警（fail-open，§12.4 绝不炸宿主）。
 *
 * §6.5 一致性口径：逐记录原子（领域单键 put / 文件整份原子写），**不是一次跨记录
 * 事务**——结算顺序（先记忆后注册表再胶囊）由 delegate 引擎固定，中断由重启对账
 * （registry.hydrate 把非终态标 interrupted）收敛，不声称整棵树一次原子落盘。
 *
 * 零依赖：不 import @deepseek-ai/*；领域句柄形状复用 governance/state-storage.ts
 * 的结构化最小面（StorageDomainHandle/StorageKvTable）。
 *
 * @module execmem/persist
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StorageDomainHandle } from '../governance/state-storage.js';
import { EXEC_STATUSES, TERMINAL_STATUSES, type ExecutionRecord, type MemoryNode } from './types.js';

/** 盘上文件名（logDir 下；与 agentos-modules.json 等同款运行目录状态文件先例）。 */
export const EXECPMEM_FILE = 'agentos-execmem.json';
/** 官方领域名（UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/ 合规）。 */
export const EXECPMEM_DOMAIN = 'agentos_execmem';
/** 领域表名。 */
export const EXECUTIONS_TABLE = 'executions';
export const MEMORY_TABLE = 'memory';

/** 盘上/领域快照形状（version 1；坏记录逐条响亮跳过，不整份拒绝——读面 fail-open）。 */
interface ExecmemSnapshot {
  version: 1;
  executions: Record<string, ExecutionRecord>;
  memory: Record<string, MemoryNode>;
}

/** 持久化通道装载结果。 */
export interface ExecmemLoadResult {
  executions: ExecutionRecord[];
  memory: MemoryNode[];
  /** 响亮忽略行（坏记录/形状漂移诊断；壳层 stderr 披露）。 */
  invalid: string[];
  /** 装载来源（'domain' | 'file' | 'memory-only'）。 */
  source: 'domain' | 'file' | 'memory-only';
}

/** 持久化通道（壳层持有；registry/memory 两库共用写出口）。 */
export interface ExecmemPersistence {
  load(): ExecmemLoadResult;
  /**
   * 写执行记录。返回 = 是否到达任一持久通道（领域或文件；纯内存模式恒 true
   * ——无持久通道可言，如实按内存态处理）。失败已响亮告警，不抛（fail-open）。
   */
  saveExecution(record: ExecutionRecord): Promise<boolean>;
  /** 写记忆节点（语义同 saveExecution；§6.5「未封存」判定消费本返回值）。 */
  saveMemory(node: MemoryNode): Promise<boolean>;
  close(): Promise<void>;
}

/** 记录形状守卫（装载面防御：缺关键键/类型漂移/状态枚举非法 → null = 响亮跳过）。 */
function asRecord(raw: unknown): ExecutionRecord | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o['executionId'] !== 'string' || o['executionId'] === '') return null;
  if (typeof o['runId'] !== 'string' || typeof o['rootSessionId'] !== 'string') return null;
  // 修复批 R4 Nit：status 枚举校验（垃圾状态记录会成永不淘换的常驻 → 按坏记录隔离）。
  if (typeof o['status'] !== 'string' || !EXEC_STATUSES.includes(o['status'] as ExecutionRecord['status'])) return null;
  if (typeof o['createdAt'] !== 'number') return null;
  return raw as ExecutionRecord;
}

/** 记忆节点形状守卫（同口径；outcome 枚举校验同 status）。 */
function asNode(raw: unknown): MemoryNode | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o['memoryId'] !== 'string' || o['memoryId'] === '') return null;
  if (typeof o['originExecutionId'] !== 'string' || typeof o['rootSessionId'] !== 'string') return null;
  if (typeof o['summary'] !== 'string' || typeof o['createdAt'] !== 'number') return null;
  if (typeof o['outcome'] !== 'string' || !EXEC_STATUSES.includes(o['outcome'] as MemoryNode['outcome'])) return null;
  return raw as MemoryNode;
}

/**
 * 合并择优秩（修复批 R4 Major）：[终态?1:0, 时间戳]——终态优先于非终态，
 * 同档比 settledAt/createdAt 新者。用于「领域 vs 文件镜像」双侧同键时取更结算一侧。
 */
function recRank(rec: ExecutionRecord): [number, number] {
  return [TERMINAL_STATUSES.includes(rec.status) ? 1 : 0, rec.settledAt ?? rec.createdAt];
}
function nodeRank(node: MemoryNode): [number, number] {
  return [TERMINAL_STATUSES.includes(node.outcome) ? 1 : 0, node.settledAt ?? node.createdAt];
}
function rankGreater(a: [number, number], b: [number, number]): boolean {
  return a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1];
}

/** 自写文件通道整份原子写（temp+rename；任何失败抛给调用方决定是否响亮忽略）。 */
function saveFile(path: string, snapshot: ExecmemSnapshot): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
}

/** 领域 put 预算 ms（修复批 R4 Nit：宿主 storage 停摆兜底——超时按当次写被拒处理、
 *  回落文件镜像；put 后台续完自愈，不无限挂起结算管线）。 */
const DOMAIN_PUT_BUDGET_MS = 5_000;

/** 有界领域写：超时 = 响亮按被拒处理（走文件兜底）；晚拒绝挂 no-op catch 防未处理告警。 */
function putWithinBudget(put: Promise<unknown>, ms: number): Promise<unknown> {
  put.catch(() => { /* 超时后晚拒绝：预算分支已接管，防未处理拒绝告警 */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`领域写超出预算（${ms}ms）`)), ms);
  });
  return Promise.race([put, budget]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

/** 通道创建入参。 */
export interface PersistenceOptions {
  /** logDir（undefined = 纯内存通道，文件镜像关闭）。 */
  logDir: string | undefined;
  /** 已打开的官方领域（null = 领域缺席，全走文件通道）。 */
  domain: StorageDomainHandle | null;
  /** 诊断出口（壳层 stderr）。 */
  log: (line: string) => void;
}

/** 单侧快照（领域或文件）的装载中间形状。 */
interface SideSnapshot {
  executions: Map<string, ExecutionRecord>;
  memory: Map<string, MemoryNode>;
  invalid: string[];
}

/**
 * 创建持久化通道。装载策略（修复批：领域+文件**按键合并**，领域优先）：
 *   - 两通道同时在场 → 逐键合并（领域键权威；**仅文件键 = 「领域写被拒、文件
 *     兜底成功」时代的回落记录，必须并入并响亮披露——否则重启即静默数据回退**）；
 *   - 领域读取失败 → 回落文件；领域缺席 → 文件；两者皆无 → 纯内存。
 * 写入策略：领域单键 put + 文件整份镜像（logDir 配置时）；领域写被拒 → 文件兜底。
 * load 幂等：二次调用返回同一快照（只读语义），不再静默返回空集。
 */
export function createExecmemPersistence(opts: PersistenceOptions): ExecmemPersistence {
  const filePath = opts.logDir !== undefined ? join(opts.logDir, EXECPMEM_FILE) : undefined;
  const domain = opts.domain;
  /** 内存镜像（文件通道的权威内容源；领域在场时也保鲜，供撤走 storage 后回退）。 */
  let mirror: ExecmemSnapshot = { version: 1, executions: {}, memory: {} };
  let loaded = false;
  let lastResult: ExecmemLoadResult = { executions: [], memory: [], invalid: [], source: 'memory-only' };

  const loadFromDomain = (sharedInvalid: string[]): SideSnapshot | null => {
    if (domain === null) return null;
    // 修复批 B-N3：记录级诊断行收在 side 局部——迭代中途抛错时随快照一起丢弃
    // （那些行描述的是从未装载的记录），只有成功才合流进共享数组。
    const side: SideSnapshot = { executions: new Map(), memory: new Map(), invalid: [] };
    try {
      for (const [key, value] of domain.table(EXECUTIONS_TABLE).entries()) {
        const rec = asRecord(value);
        if (rec === null) { side.invalid.push(`领域执行记录 ${key} 形状非法，跳过`); continue; }
        // 修复批 R4 Nit：键/id 不一致响亮披露（与文件侧 loadFromFile 诊断对称）。
        if (rec.executionId !== key) side.invalid.push(`领域执行记录键 ${key} 与 executionId 不一致，按键对齐`);
        side.executions.set(rec.executionId === key ? rec.executionId : key, rec.executionId === key ? rec : { ...rec, executionId: key });
      }
      for (const [key, value] of domain.table(MEMORY_TABLE).entries()) {
        const node = asNode(value);
        if (node === null) { side.invalid.push(`领域记忆节点 ${key} 形状非法，跳过`); continue; }
        if (node.memoryId !== key) side.invalid.push(`领域记忆节点键 ${key} 与 memoryId 不一致，按键对齐`);
        side.memory.set(node.memoryId === key ? node.memoryId : key, node.memoryId === key ? node : { ...node, memoryId: key });
      }
    } catch (e: unknown) {
      sharedInvalid.push(`领域读取失败（${e instanceof Error ? e.message : String(e)}），回落文件通道`);
      return null;
    }
    sharedInvalid.push(...side.invalid);
    return side;
  };

  const loadFromFile = (invalid: string[]): SideSnapshot => {
    const side: SideSnapshot = { executions: new Map(), memory: new Map(), invalid };
    if (filePath === undefined) return side;
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        invalid.push('execmem 文件形状非法（须为对象），按空载起');
        return side;
      }
      const o = raw as Record<string, unknown>;
      const execTable = o['executions'];
      if (execTable !== null && typeof execTable === 'object' && !Array.isArray(execTable)) {
        for (const [key, value] of Object.entries(execTable as Record<string, unknown>)) {
          const rec = asRecord(value);
          if (rec === null) { invalid.push(`执行记录 ${key} 形状非法，跳过`); continue; }
          const aligned = rec.executionId === key ? rec : { ...rec, executionId: key };
          if (rec.executionId !== key) invalid.push(`执行记录键 ${key} 与 executionId 不一致，按键对齐`);
          side.executions.set(key, aligned);
        }
      }
      const memTable = o['memory'];
      if (memTable !== null && typeof memTable === 'object' && !Array.isArray(memTable)) {
        for (const [key, value] of Object.entries(memTable as Record<string, unknown>)) {
          const node = asNode(value);
          if (node === null) { invalid.push(`记忆节点 ${key} 形状非法，跳过`); continue; }
          const aligned = node.memoryId === key ? node : { ...node, memoryId: key };
          if (node.memoryId !== key) invalid.push(`记忆节点键 ${key} 与 memoryId 不一致，按键对齐`);
          side.memory.set(key, aligned);
        }
      }
    } catch (e: unknown) {
      invalid.push(`execmem 文件读取失败（${e instanceof Error ? e.message : String(e)}），按空载起`);
    }
    return side;
  };

  const rewriteMirrorFile = (): void => {
    if (filePath === undefined) return;
    try {
      saveFile(filePath, mirror);
    } catch (e: unknown) {
      opts.log(`execmem 文件镜像写失败（${e instanceof Error ? e.message : String(e)}）`);
    }
  };

  /**
   * 双通道写：领域单键 put（在场时权威）+ 文件整份镜像（保鲜，供撤走 storage 后回退）。
   * 返回 = 是否到达任一持久通道；纯内存模式（无领域且无 logDir）恒 true——内存库
   * 本身即通道（启动已如实披露 source=memory-only），不是「写入失败」，不得误报未封存。
   * 有持久通道但全部失败 → 响亮告警返回 false（§6.5 未封存判定据此降级），绝不抛。
   */
  const writeBoth = async (table: string, key: string, value: unknown, what: string): Promise<boolean> => {
    if (domain === null && filePath === undefined) return true;
    let durable = false;
    if (domain !== null) {
      try {
        await putWithinBudget(domain.table(table).put(key, value), DOMAIN_PUT_BUDGET_MS);
        durable = true;
      } catch (e: unknown) {
        opts.log(`execmem 领域写${what}被拒（${e instanceof Error ? e.message : String(e)}），文件镜像兜底`);
      }
    }
    if (filePath !== undefined) {
      try {
        saveFile(filePath, mirror);
        durable = true;
      } catch (e: unknown) {
        opts.log(`execmem 文件镜像写${what}失败（${e instanceof Error ? e.message : String(e)}）`);
      }
    }
    if (!durable) opts.log(`execmem ${what} ${key} 全持久通道失败（未封存语义由调用方消费）`);
    return durable;
  };

  return {
    load(): ExecmemLoadResult {
      if (loaded) return lastResult; // 幂等：同一快照（只读语义），不静默返回空集
      loaded = true;
      const invalid: string[] = [];
      const domainSide = loadFromDomain(invalid);
      const fileSide = loadFromFile(invalid);
      // 合并（修复批 R4 Major）：逐键取「更结算」一侧——终态 > 非终态，同档比时间戳新者。
      // 仅文件键 = 领域写被拒回落记录；双侧同键但文件侧更新 = 领域末次写被拒、文件兜底成功
      // （领域留旧态、文件留新态——无条件领域权威会丢真实终态 → 重启误标 interrupted 且镜像回写盖旧值）。
      const mergedExec = new Map<string, ExecutionRecord>(domainSide?.executions ?? []);
      const mergedMem = new Map<string, MemoryNode>(domainSide?.memory ?? []);
      let fileOnly = 0;
      let fileNewer = 0;
      for (const [key, rec] of fileSide.executions) {
        const cur = mergedExec.get(key);
        if (cur === undefined) { mergedExec.set(key, rec); fileOnly += 1; continue; }
        if (rankGreater(recRank(rec), recRank(cur))) { mergedExec.set(key, rec); fileNewer += 1; }
      }
      for (const [key, node] of fileSide.memory) {
        const cur = mergedMem.get(key);
        if (cur === undefined) { mergedMem.set(key, node); fileOnly += 1; continue; }
        if (rankGreater(nodeRank(node), nodeRank(cur))) { mergedMem.set(key, node); fileNewer += 1; }
      }
      if (fileOnly > 0 || fileNewer > 0) {
        opts.log(`execmem 装载合并：${String(fileOnly)} 条仅存于文件镜像（领域写被拒回落时代），${String(fileNewer)} 条文件镜像侧结算更新（领域末次写被拒），均已并入防静默丢失`);
      }
      const executions = [...mergedExec.values()];
      const memory = [...mergedMem.values()];
      for (const rec of executions) mirror.executions[rec.executionId] = rec;
      for (const node of memory) mirror.memory[node.memoryId] = node;
      const source: ExecmemLoadResult['source'] = domainSide !== null ? 'domain'
        : filePath !== undefined ? 'file' : 'memory-only';
      lastResult = { executions, memory, invalid, source };
      return lastResult;
    },

    async saveExecution(record: ExecutionRecord): Promise<boolean> {
      mirror.executions[record.executionId] = record;
      return writeBoth(EXECUTIONS_TABLE, record.executionId, record, '执行记录');
    },

    async saveMemory(node: MemoryNode): Promise<boolean> {
      mirror.memory[node.memoryId] = node;
      return writeBoth(MEMORY_TABLE, node.memoryId, node, '记忆节点');
    },

    async close(): Promise<void> {
      // 领域关闭由壳层统一 drain（state-storage 同口径）；此处只确保镜像保鲜。
      rewriteMirrorFile();
    },
  };
}