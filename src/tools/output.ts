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
 * v0.7.0-pre 起 agentos 十一件工具从未声明 output ⇒ 自 rc.3 宿主起**全部静默未注册**
 * （桌面 stderr 被丢弃故不可见）。本文件统一补齐：
 *
 *   1. jsonSafeMemData —— Buffer 载荷 → 无损 JSON（有效 UTF-8 → 文本；否则 base64 + 标志）
 *   2. okSchema        —— 全工具共用结果骨架：ok:boolean（required）+ error{code,message}
 *                         （出现时必为该形状）；载荷字段只对**有类型保证**的键声明类型，
 *                         additionalProperties 一律不设（放开 = 载荷演进不破契约）
 *   3. renderValue     —— 统一 render = 结果全文 JSON 文本块（对模型无损、零口径漂移；
 *                         大载荷已由参数封顶：mem_read maxBytes / console tailLines）
 *   4. TOOL_OUTPUT_SPECS + withToolOutputs —— 按工具名挂 output；mem/console 工厂出口调用
 *
 * 官方 defineTool 的属性内 `required: true` 是作者 DSL 语法糖（编译层展开），raw
 * register 不经过编译器——本文件全部用 raw 风格，不引入 @deepseek-ai/* 依赖（纪律不变）。
 */

import type { RawToolDef, ToolOutputFace } from './types.js';

/** output 未挂前的中间定义形状（工厂内部构造用；withToolOutputs 补齐后即 RawToolDef）。 */
export type PendingToolDef = Omit<RawToolDef, 'output'>;

// ---------------------------------------------------------------------------
// Buffer → 无损 JSON（mem_read 唯一消费点；readShare 无工具面）
// ---------------------------------------------------------------------------

/**
 * 把池结果里的 Buffer data 归一为无损 JSON：
 * 有效 UTF-8 → 原文本（base64 键不落）；否则 → base64 字符串 + `base64: true`
 * （与 mem_write 的 base64 参数对称，往返无损）。非 Buffer 输入原样返回。
 */
export function jsonSafeMemData(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const v = value as Record<string, unknown>;
  if (!Buffer.isBuffer(v.data)) return value;
  const buf = v.data as Buffer;
  const text = buf.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(buf)) return { ...v, data: text };
  return { ...v, data: buf.toString('base64'), base64: true };
}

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

/**
 * 全工具共用结果骨架 + 逐工具载荷键面。root required=['ok']：所有返回路径
 * （okResult/toResult/disabled/noPool/NO_SESSION）恒落 ok 布尔——宿主逐调用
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

// ---------------------------------------------------------------------------
// 逐工具 output 规格表（mem 九件 + console 两件）
// ---------------------------------------------------------------------------

/** 按工具名索引的 output 规格（withToolOutputs 消费；新工具必须在此登记）。 */
export const TOOL_OUTPUT_SPECS: Record<string, ToolOutputFace> = {
  // ---- mem＿＊ 九件（载荷形状 = src/mem/pool.ts 六结果接口 + stat/gc）----
  'mem_alloc': { schema: okSchema({ page: S.obj }), render: renderValue },
  'mem_read': {
    schema: okSchema({ name: S.str, size: S.num, truncated: S.bool, data: S.str, base64: S.bool, atime: S.num }),
    render: renderValue,
  },
  'mem_write': { schema: okSchema({ name: S.str, bytes: S.num, prevBytes: S.num }), render: renderValue },
  'mem_free': { schema: okSchema({ name: S.str, refs: S.num, deleted: S.bool }), render: renderValue },
  'mem_persist': { schema: okSchema({ name: S.str, destPath: S.str, bytes: S.num }), render: renderValue },
  'mem_share': { schema: okSchema({ shareId: S.str, bytes: S.num }), render: renderValue },
  'release_share': { schema: okSchema({ shareId: S.str, refs: S.num, reclaimed: S.bool }), render: renderValue },
  'mem_gc': { schema: okSchema({ scratchExpired: S.num, pagesFreed: S.num, freedBytes: S.num }), render: renderValue },
  'mem_stat': {
    schema: okSchema({
      usedBytes: S.num, poolLimitBytes: S.num, level: S.num,
      sessions: S.obj, shared: S.obj, evictions: S.obj,
      pressureSweeps: S.num, pendingDeletes: S.num,
    }),
    render: renderValue,
  },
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
