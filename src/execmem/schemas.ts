/**
 * execmem/schemas.ts — agentos_execmem 官方领域声明（设计书 §7.4「storageDomain 是
 * 执行记录、跨会话记忆目录和回投箱的权威存储」→ P1 落地 executions/memory 两表）。
 *
 * 与 governance/state-storage.ts 三领域（upstreams/mix/modules）同款口径：
 *   - 零依赖：RecordSchema 只需 parse（官方运行时校验只调它）；手写严格 parse 包装，
 *     坏记录抛错 = 官方损坏隔离（整个 open 拒 invalid-record → 壳层 fail-open 回退
 *     文件通道，persist.ts 承接）；
 *   - 领域/表名 UNIT_NAME_RE 合规（agentos_execmem / executions / memory）；
 *   - 新子系统无历史包袱：不设 global 迁移标记（StateDomainSpec.global 可选），
 *     文件镜像保鲜口径见 persist.ts。
 *
 * parse 守卫 = 形状层（关键键类型/枚举），不做语义复核——语义防御在装载读面
 * （persist.ts asRecord/asNode）与引擎消费面双层兜底。
 *
 * @module execmem/schemas
 */
import type { RecordSchema, StateDomainSpec } from '../governance/state-storage.js';
import { EXEC_STATUSES, TERMINAL_STATUSES, type ExecutionRecord, type MemoryNode } from './types.js';

function fail(what: string, reason: string): never {
  throw new Error(`${what}: ${reason}`);
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** 执行记录 parse（权威数据损坏隔离口径：形状非法 → 抛错 → open 拒 → 文件通道回退）。 */
export const executionRecordSchema: RecordSchema = {
  parse(raw: unknown): ExecutionRecord {
    if (!isObj(raw)) fail('execution record', 'not an object');
    for (const key of ['executionId', 'runId', 'rootSessionId', 'purpose'] as const) {
      if (typeof raw[key] !== 'string' || (raw[key] as string) === '') fail('execution record', `${key} must be non-empty string`);
    }
    if (raw['level'] !== 2 && raw['level'] !== 3) fail('execution record', 'level must be 2 or 3 (P3 双层)');
    if (typeof raw['status'] !== 'string' || !EXEC_STATUSES.includes(raw['status'] as ExecutionRecord['status'])) {
      fail('execution record', `status must be one of ${EXEC_STATUSES.join('|')}`);
    }
    if (typeof raw['createdAt'] !== 'number' || !Number.isFinite(raw['createdAt'])) fail('execution record', 'createdAt must be number');
    if (!isObj(raw['capabilities']) || !Array.isArray(raw['capabilities']['tools'])) fail('execution record', 'capabilities.tools must be array');
    if (raw['taskKind'] !== 'delegate') fail('execution record', 'taskKind must be delegate');
    if (raw['executionMode'] !== 'L2-fork' && raw['executionMode'] !== 'L3-session') {
      fail('execution record', 'executionMode must be L2-fork or L3-session');
    }
    // P3 一致性：level 与 executionMode 必须同调（2 ↔ L2-fork，3 ↔ L3-session）。
    if ((raw['level'] === 2) !== (raw['executionMode'] === 'L2-fork')) {
      fail('execution record', 'level and executionMode disagree (2↔L2-fork, 3↔L3-session)');
    }
    if (raw['settledAt'] !== null && typeof raw['settledAt'] !== 'number') fail('execution record', 'settledAt must be number|null');
    if (raw['memoryId'] !== null && typeof raw['memoryId'] !== 'string') fail('execution record', 'memoryId must be string|null');
    if (raw['nativeSessionId'] !== null && typeof raw['nativeSessionId'] !== 'string') fail('execution record', 'nativeSessionId must be string|null');
    if (typeof raw['memoryUnsealed'] !== 'boolean') fail('execution record', 'memoryUnsealed must be boolean');
    if (raw['parentExecutionId'] !== null && typeof raw['parentExecutionId'] !== 'string') fail('execution record', 'parentExecutionId must be string|null');
    if (raw['originToolCallId'] !== null && typeof raw['originToolCallId'] !== 'string') fail('execution record', 'originToolCallId must be string|null');
    if (TERMINAL_STATUSES.includes(raw['status'] as ExecutionRecord['status']) && raw['settledAt'] === null) {
      fail('execution record', 'terminal status requires settledAt');
    }
    return raw as unknown as ExecutionRecord;
  },
};

/** 记忆节点 parse（同口径）。 */
export const memoryNodeSchema: RecordSchema = {
  parse(raw: unknown): MemoryNode {
    if (!isObj(raw)) fail('memory node', 'not an object');
    for (const key of ['memoryId', 'rootSessionId', 'originExecutionId', 'summary'] as const) {
      if (typeof raw[key] !== 'string' || (raw[key] === '' && key !== 'summary')) fail('memory node', `${key} must be string (summary 可空串)`);
    }
    if (typeof raw['summary'] !== 'string') fail('memory node', 'summary must be string');
    if (typeof raw['outcome'] !== 'string' || !EXEC_STATUSES.includes(raw['outcome'] as MemoryNode['outcome'])) {
      fail('memory node', `outcome must be one of ${EXEC_STATUSES.join('|')}`);
    }
    if (typeof raw['revision'] !== 'number' || !Number.isInteger(raw['revision']) || (raw['revision'] as number) < 1) {
      fail('memory node', 'revision must be positive integer');
    }
    if (typeof raw['createdAt'] !== 'number' || !Number.isFinite(raw['createdAt'])) fail('memory node', 'createdAt must be number');
    if (!Array.isArray(raw['evidenceRefs']) || !Array.isArray(raw['ancestorExecutionIds']) || !Array.isArray(raw['childrenIndex']) || !Array.isArray(raw['keywords'])) {
      fail('memory node', 'evidenceRefs/ancestorExecutionIds/childrenIndex/keywords must be arrays');
    }
    if (!isObj(raw['integrity']) || typeof raw['integrity']['state'] !== 'string') fail('memory node', 'integrity.state must be string');
    if (raw['parentMemoryId'] !== null && typeof raw['parentMemoryId'] !== 'string') fail('memory node', 'parentMemoryId must be string|null');
    if (raw['settledAt'] !== null && typeof raw['settledAt'] !== 'number') fail('memory node', 'settledAt must be number|null');
    return raw as unknown as MemoryNode;
  },
};

/** 领域声明（version 1；两表；无 global 迁移标记——新子系统无历史包袱）。 */
export const EXECPMEM_DOMAIN_SPEC: StateDomainSpec = {
  name: 'agentos_execmem',
  version: 1,
  tables: {
    executions: { valueSchema: executionRecordSchema },
    memory: { valueSchema: memoryNodeSchema },
  },
};