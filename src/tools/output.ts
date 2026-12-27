/**
 * tools/output.ts — 宿主 output 契约的统一落点（v0.17.0，P1 修复批）。
 *
 * 背景（app.asar 实证，2026-10-31）：0.2.1-rc.3 宿主 dsh-tools register **强制**
 * 每个工具声明 `output: { schema, render, presentationMeta? }`（缺省即 TypeError），
 * 且每次成功调用都对 execute 返回值做两道闸：
 *   ① 无损 JSON 快照——只认普通对象/数组/标量，**Buffer 直接 ToolOutputError**；
 *   ② output.schema 校验——raw JSON-Schema 子集（type/oneOf/properties/required/
 *      additionalProperties/items/enum/const + 注释键），`required` 只认 type:"object"
 *      节点上的字符串数组。
 * v0.7.0-pre 起 agentos 工具（曾为 mem+console 十一件，v0.21.0 起 console 两件）从未声明 output ⇒ 自 rc.3 宿主起**全部静默未注册**
 * （桌面 stderr 被丢弃故不可见）。本文件统一补齐：
 *
 *   1. okSchema        —— 全工具共用结果骨架：ok:boolean（required）+ error{code,message}
 *                         （出现时必为该形状）；载荷字段只对**有类型保证**的键声明类型，
 *                         additionalProperties 一律不设（放开 = 载荷演进不破契约）
 *   2. renderValue     —— 统一 render = 结果全文 JSON 文本块（对模型无损、零口径漂移；
 *                         大载荷已由参数封顶：console tailLines）
 *   3. TOOL_OUTPUT_SPECS + withToolOutputs —— 按工具名挂 output；console 工厂出口调用
 *
 * 官方 defineTool 的属性内 `required: true` 是作者 DSL 语法糖（编译层展开），raw
 * register 不经过编译器——本文件全部用 raw 风格，不引入 @deepseek-ai/* 依赖（纪律不变）。
 */

import type { RawToolDef, ToolOutputFace } from './types.js';

/** output 未挂前的中间定义形状（工厂内部构造用；withToolOutputs 补齐后即 RawToolDef）。 */
export type PendingToolDef = Omit<RawToolDef, 'output'>;

// ---------------------------------------------------------------------------
// schema 骨架与 render
// ---------------------------------------------------------------------------

/** 属性便捷别名（raw 子集：type 字符串 + 注释键 only）。 */
const S = {
  str: { type: 'string' },
  num: { type: 'number' },
  bool: { type: 'boolean' },
  obj: { type: 'object' },
} as const;

/** exitCode = number | null（killed 时 null——被信号击杀无退出码语义）。 */
const NUM_OR_NULL = { oneOf: [{ type: 'number' }, { type: 'null' }] };
/** 可空载荷（P2-B 真宿主实弹教训：异步受理档 capsule/capsuleText=null，
 *  裸 type 声明被宿主值校验拒绝——「returned invalid output」；oneOf null 分支
 *  与 NUM_OR_NULL 同形，宿主已实证接受）。 */
const STR_OR_NULL = { oneOf: [{ type: 'string' }, { type: 'null' }] };
const OBJ_OR_NULL = { oneOf: [{ type: 'object' }, { type: 'null' }] };

/**
 * 全工具共用结果骨架 + 逐工具载荷键面。root required=['ok']：所有返回路径
 * （okResult/toResult/disabled/NO_SESSION）恒落 ok 布尔——宿主逐调用
 * 校验对齐真实契约，载荷其余字段靠缺省的 additionalProperties 放开。
 */
function okSchema(extra: Record<string, unknown> = {}): unknown {
  return {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      error: {
        type: 'object',
        properties: { code: S.str, message: S.str },
        required: ['code', 'message'],
      },
      ...extra,
    },
    required: ['ok'],
  };
}

/** 统一 render：结果全文 JSON 文本块（官方内容块形状 [{type:'text',text}]）。 */
function renderValue(_args: Record<string, unknown>, value: unknown): unknown {
  return [{ type: 'text', text: JSON.stringify(value) ?? String(value) }];
}

/**
 * execmem 工具结构化展示元数据（P4 客户端投影面）：宿主把 presentationMeta(args,value)
 * 持久化到 tool/result、客户端从结果块 meta 读取——future-session 的 childSessionId
 * 已实证同一路径（kb tools.md + shadow.js/client.js 先例）。从信封抽取已知键
 * （缺键即弃、无损 JSON）：executionId/nativeSessionId/memoryId/status/level/
 * parentExecutionId/pending/alreadySettled——客户端据此做执行记录关联、L2 跳转、
 * L3 浮窗与任务树映射，不扫 DOM 文本。
 */
function execmemMeta(_args: Record<string, unknown>, value: unknown): unknown {
  const v = (typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const capsule = (typeof v['capsule'] === 'object' && v['capsule'] !== null ? v['capsule'] : {}) as Record<string, unknown>;
  const memory = (typeof v['memory'] === 'object' && v['memory'] !== null ? v['memory'] : {}) as Record<string, unknown>;
  const execution = (typeof v['execution'] === 'object' && v['execution'] !== null ? v['execution'] : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const pick = (key: string, val: unknown): void => {
    if (val !== undefined && val !== null) out[key] = val;
  };
  // 校对批 P4 N-1：记忆面回退 originExecutionId（memory_search/read 的记忆↔执行关联）、
  // status 回退单条档 execution.status（agentos_status 单条信封无顶层 status）。
  pick('executionId', v['executionId'] ?? execution['executionId'] ?? memory['originExecutionId']);
  pick('nativeSessionId', capsule['nativeSessionId'] ?? execution['nativeSessionId']);
  pick('memoryId', capsule['memoryId'] ?? memory['memoryId'] ?? v['memoryId']);
  pick('status', v['status'] ?? execution['status']);
  pick('level', capsule['level'] ?? execution['level']);
  pick('parentExecutionId', execution['parentExecutionId']);
  pick('pending', v['pending']);
  pick('alreadySettled', v['alreadySettled']);
  return { agentos: out };
}

// ---------------------------------------------------------------------------
// 逐工具 output 规格表（console 两件）
// ---------------------------------------------------------------------------

/** 按工具名索引的 output 规格（withToolOutputs 消费；新工具必须在此登记）。 */
export const TOOL_OUTPUT_SPECS: Record<string, ToolOutputFace> = {
  // ---- console 两件（载荷形状 = src/console/types.ts ConsoleRunResult/StatusResult）----
  'console_run': {
    schema: okSchema({
      jobId: S.str, status: S.str, exitCode: NUM_OR_NULL, output: S.str,
      truncated: S.bool, logPath: S.str, accepted: S.bool, expiresAt: S.num,
    }),
    render: renderValue,
  },
  'console_status': {
    schema: okSchema({ job: S.obj, newOutput: S.str, nextOffset: S.num, done: S.bool }),
    render: renderValue,
  },
  // ---- execmem 一件（载荷形状 = src/tools/execmem-tools.ts outcomeToEnvelope 出口；
  //      P2-B 起 async=true = 异步受理档，胶囊由 agentos_wait 取）----
  'agentos_delegate': {
    schema: okSchema({
      executionId: S.str, status: S.str, capsuleText: STR_OR_NULL, capsule: OBJ_OR_NULL, durationMs: S.num, async: S.bool,
    }),
    render: renderValue,
    presentationMeta: execmemMeta,
  },
  // ---- execmem P2-B 句柄管理三件（§5.6/§6.7/§10.2；载荷可空档同口径 oneOf null）----
  'agentos_wait': {
    schema: okSchema({
      executionId: S.str, status: STR_OR_NULL, capsule: OBJ_OR_NULL, capsuleText: STR_OR_NULL,
      durationMs: S.num, pending: S.bool, hint: S.str,
    }),
    render: renderValue,
    presentationMeta: execmemMeta,
  },
  'agentos_cancel': {
    schema: okSchema({
      executionId: S.str, status: STR_OR_NULL, accepted: S.bool, alreadySettled: S.bool,
      hint: S.str, note: S.str, cascadedChildren: S.num,
    }),
    render: renderValue,
    presentationMeta: execmemMeta,
  },
  'agentos_status': {
    schema: okSchema({
      execution: S.obj, executions: { type: 'array', items: S.obj }, count: S.num, inFlight: S.bool,
    }),
    render: renderValue,
    presentationMeta: execmemMeta,
  },
  // ---- execmem P2 记忆回想两件（P2-B：read 加 transcript 档载荷）----
  'memory_search': {
    schema: okSchema({ matches: { type: 'array', items: S.obj }, count: S.num }),
    render: renderValue,
    presentationMeta: execmemMeta,
  },
  'memory_read': {
    schema: okSchema({ memory: S.obj, transcript: S.obj, transcriptText: S.str }),
    render: renderValue,
    presentationMeta: execmemMeta,
  },
};

/**
 * 给工具定义挂 output（工厂出口统一调用）。漏登记 = 编排期响亮失败
 * （宿主 register 也会拒，但不许静默走到那一步）。
 */
export function withToolOutputs(defs: Array<Omit<RawToolDef, 'output'>>): RawToolDef[] {
  return defs.map((def) => {
    const spec = TOOL_OUTPUT_SPECS[def.name];
    if (spec === undefined) {
      throw new Error(`withToolOutputs: tool "${def.name}" has no TOOL_OUTPUT_SPECS entry (host rc.3 requires output)`);
    }
    return { ...def, output: spec };
  });
}
