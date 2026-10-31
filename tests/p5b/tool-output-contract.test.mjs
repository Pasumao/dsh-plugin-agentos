/**
 * tests/p5b/tool-output-contract.test.mjs — 宿主工具 output 契约回归（v0.17.0 P1）。
 *
 * 背景（app.asar 实证，2026-10-31）：0.2.1-rc.3 宿主 dsh-tools register 强制
 * `output: { schema, render, presentationMeta? }`，且逐调用对 execute 返回值做
 * 无损 JSON 快照 + schema 校验。v0.7.0-pre 起十一件工具从未声明 output ⇒ rc.3
 * 宿主对 mem_alloc 抛 TypeError，整批静默未挂（桌面 stderr 被丢弃故不可见）。
 *
 * 本文件把宿主两道闸以桩复刻入仓（口径 = dsh-tools@0.2.1-rc.5 lib/index.js：
 * register 静态闸 index.js:2974-2979 + assertSupportedJsonSchema 子集检查
 * checkSchemaNode/checkObjectSchemaTail + 值校验 validateJsonSchemaValue）；
 * 真机全链路由 headless 引导核验（boot stderr 应出现 `tools registered: …`，
 * 且不再有 `tools registration failed`）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemTools } from '../../dist/tools/mem-tools.js';
import { createConsoleTools } from '../../dist/tools/console-tools.js';
import { TOOL_OUTPUT_SPECS, jsonSafeMemData } from '../../dist/tools/output.js';

const allDefs = [
  ...createMemTools({ memPoolFor: () => null }),
  ...createConsoleTools({ consoleHost: null }),
];

// ---------------------------------------------------------------------------
// 宿主闸桩一：register 静态校验（output 形状 + schema 子集）
// ---------------------------------------------------------------------------

const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
const KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  // 注释键（ANNOTATION_KEYWORDS）
  'title', 'description', 'default', 'examples',
]);

/** 宿主 assertSupportedJsonSchema 子集检查的桩复刻（checkSchemaNode 语义）。 */
function checkSchemaNode(node, path, ancestors = new Set()) {
  const v = [];
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return [`${path} must be a schema object`];
  }
  if (ancestors.has(node)) return [`${path} is circular`];
  const seen = new Set(ancestors);
  seen.add(node);
  for (const key of Object.keys(node)) {
    if (!KEYWORDS.has(key)) v.push(`${path}.${key} is not a supported keyword`);
  }
  const hasType = Object.hasOwn(node, 'type');
  const hasOneOf = Object.hasOwn(node, 'oneOf');
  if (hasType && hasOneOf) return [...v, `${path} cannot declare both type and oneOf`];
  if (hasOneOf) {
    const branches = node.oneOf;
    if (!Array.isArray(branches) || branches.length < 2) v.push(`${path}.oneOf must be an array of at least two schemas`);
    else for (let i = 0; i < branches.length; i++) v.push(...checkSchemaNode(branches[i], `${path}.oneOf[${i}]`, seen));
    return v;
  }
  if (!hasType) {
    // 无类型节点 = 无约束，合法（宿主：lossless JSON 值即可）
    return v;
  }
  const t = node.type;
  if (typeof t !== 'string' || !SCHEMA_TYPES.includes(t)) return [...v, `${path}.type must be one of ${SCHEMA_TYPES.join('/')}`];
  const onlyOn = { properties: 'object', required: 'object', additionalProperties: 'object', items: 'array', enum: 'scalar', const: 'scalar' };
  for (const [key, types] of Object.entries(onlyOn)) {
    if (!Object.hasOwn(node, key)) continue;
    if (types === 'object' && t !== 'object') v.push(`${path}.${key} is not supported on type "${t}"`);
    if (types === 'array' && t !== 'array') v.push(`${path}.${key} is not supported on type "${t}"`);
    if (types === 'scalar' && t === 'object') v.push(`${path}.${key} is not supported on type "${t}"`);
    if (types === 'scalar' && t === 'array') v.push(`${path}.${key} is not supported on type "${t}"`);
  }
  if (Object.hasOwn(node, 'required')) {
    if (!Array.isArray(node.required) || node.required.some((x) => typeof x !== 'string')) {
      v.push(`${path}.required must be an array of strings`);
    } else if (t === 'object') {
      const props = node.properties ?? {};
      for (const key of node.required) {
        if (typeof props !== 'object' || props === null || !Object.hasOwn(props, key)) {
          v.push(`${path}.required names "${key}" which is not in properties`);
        }
      }
    }
  }
  if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
    v.push(`${path}.additionalProperties must be a boolean`);
  }
  if (t === 'object' && node.properties != null) {
    if (typeof node.properties !== 'object' || Array.isArray(node.properties)) {
      v.push(`${path}.properties must be an object of schemas`);
    } else {
      for (const [key, child] of Object.entries(node.properties)) {
        v.push(...checkSchemaNode(child, `${path}.properties.${key}`, seen));
      }
    }
  }
  if (t === 'array' && Object.hasOwn(node, 'items')) {
    v.push(...checkSchemaNode(node.items, `${path}.items`, seen));
  }
  return v;
}

/** 宿主 register 静态闸（index.js:2974-2979 桩复刻）：返回 null=过，字符串=拒因。 */
function hostRegisterGate(def) {
  const output = def.output;
  if (output === undefined || typeof output !== 'object' || typeof output.render !== 'function'
    || (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')) {
    return `tool "${def.name}" must declare output { schema, render, presentationMeta? }`;
  }
  const violations = checkSchemaNode(output.schema, 'schema');
  return violations.length > 0 ? violations.join('; ') : null;
}

// ---------------------------------------------------------------------------
// 宿主闸桩二：值校验（validateJsonSchemaValue 语义，本仓用到的子集）
// ---------------------------------------------------------------------------

/** 对象层 required + 类型 + additionalProperties:false 的值校验桩。 */
function checkValue(schema, value, path = 'value') {
  if (typeof schema !== 'object' || schema === null) return [];
  const v = [];
  if (Object.hasOwn(schema, 'oneOf')) {
    const matches = schema.oneOf.filter((branch) => checkValue(branch, value, path).length === 0).length;
    if (matches !== 1) v.push(`"${path}" must match exactly one oneOf branch (matched ${matches})`);
    return v;
  }
  const t = Object.hasOwn(schema, 'type') ? schema.type : undefined;
  if (t === undefined) {
    return isLossless(value) ? [] : [`"${path}" must be a lossless JSON value`];
  }
  switch (t) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`"${path}" must be an object`];
      const props = schema.properties ?? {};
      for (const key of schema.required ?? []) {
        if (!(key in value) || value[key] === undefined) v.push(`missing required property "${path}.${key}"`);
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!(key in props)) v.push(`"${path}.${key}" is not a declared property (additionalProperties: false)`);
        }
      }
      for (const [key, child] of Object.entries(props)) {
        if (key in value && value[key] !== undefined) v.push(...checkValue(child, value[key], `${path}.${key}`));
      }
      return v;
    }
    case 'array':
      if (!Array.isArray(value)) return [`"${path}" must be an array`];
      return schema.items ? value.flatMap((entry, i) => checkValue(schema.items, entry, `${path}[${i}]`)) : [];
    case 'string':
      return typeof value === 'string' ? [] : [`"${path}" must be a string`];
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? [] : [`"${path}" must be a finite number`];
    case 'integer':
      return Number.isInteger(value) ? [] : [`"${path}" must be an integer`];
    case 'boolean':
      return typeof value === 'boolean' ? [] : [`"${path}" must be a boolean`];
    case 'null':
      return value === null ? [] : [`"${path}" must be null`];
    default:
      return [`"${path}" unknown type`];
  }
}

/** 无损 JSON 判定（dsh-util-values walkJsonValue 口径：普通对象/数组/标量）。 */
function isLossless(value, ancestors = new Set()) {
  if (value === null) return true;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return true;
  if (t === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (t !== 'object') return false;
  if (ancestors.has(value)) return false;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    const seen = new Set(ancestors); seen.add(value);
    return value.every((entry) => isLossless(entry, seen));
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const seen = new Set(ancestors); seen.add(value);
  return Object.values(value).every((entry) => isLossless(entry, seen));
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

test('v0.17.0 契约：十一件工具全部通过宿主 register 静态闸（output + schema 子集）', () => {
  assert.equal(allDefs.length, 11);
  for (const def of allDefs) {
    const rejected = hostRegisterGate(def);
    assert.equal(rejected, null, `${def.name} should pass host register gate: ${rejected}`);
  }
});

test('v0.17.0 契约：output 规格表逐名登记（漏登记在 withToolOutputs 编排期响亮失败）', () => {
  for (const def of allDefs) {
    assert.ok(TOOL_OUTPUT_SPECS[def.name] !== undefined, `${def.name} missing from TOOL_OUTPUT_SPECS`);
    assert.equal(def.output, TOOL_OUTPUT_SPECS[def.name]);
  }
  assert.equal(Object.keys(TOOL_OUTPUT_SPECS).length, 11);
});

test('v0.17.0 契约：样本值（成功/错误两路）过宿主值校验', () => {
  const samples = {
    mem_alloc: [
      { ok: true, page: { name: 'p', path: '/x', bytes: 1, atime: 1, refs: 1, evicted: false } },
      { ok: false, error: { code: 'MEM_OOM', message: 'quota exceeded' } },
    ],
    mem_read: [
      { ok: true, name: 'p', size: 5, truncated: false, data: 'hello', atime: 1 },
      { ok: false, error: { code: 'MEM_NOT_FOUND', message: 'no page' } },
    ],
    mem_write: [
      { ok: true, name: 'p', bytes: 3, prevBytes: 0 },
      { ok: false, error: { code: 'MEM_OOM', message: 'full' } },
    ],
    mem_free: [
      { ok: true, name: 'p', refs: 0, deleted: true },
      { ok: false, error: { code: 'MEM_ERROR', message: 'x' } },
    ],
    mem_persist: [
      { ok: true, name: 'p', destPath: 'D:/x/y.txt', bytes: 9 },
      { ok: false, error: { code: 'MEM_ERROR', message: 'x' } },
    ],
    mem_share: [{ ok: true, shareId: 's1', bytes: 9 }],
    release_share: [
      { ok: true, shareId: 's1', refs: 0, reclaimed: true },
      { ok: true, shareId: 's1', refs: 2 },
    ],
    mem_gc: [{ ok: true, scratchExpired: 1, pagesFreed: 0, freedBytes: 10 }],
    mem_stat: [{
      ok: true, usedBytes: 1, poolLimitBytes: 2, level: 0.5,
      sessions: { a: { bytes: 1, pages: 1 } }, shared: { segments: 0, bytes: 0 },
      evictions: { scratchExpired: 0, gcRuns: 0, orphansReclaimed: 0 },
      pressureSweeps: 0, pendingDeletes: 0,
    }],
    console_run: [
      { ok: true, jobId: 'j1', status: 'done', exitCode: 0, output: 'hi', truncated: false, logPath: 'D:/x.log' },
      { ok: true, jobId: 'j2', status: 'killed', exitCode: null, output: '', truncated: false, logPath: 'D:/x.log' },
      { ok: true, jobId: 'j3', status: 'running', output: '', truncated: false, logPath: 'D:/x.log', accepted: true, expiresAt: 123 },
      { ok: false, error: { code: 'CONSOLE_POOL_BUSY', message: 'busy' } },
    ],
    console_status: [
      { ok: true, job: { jobId: 'j1', mode: 'sync', status: 'done', t0: 1, logPath: 'p' }, newOutput: 'more', nextOffset: 12, done: true },
      { ok: false, error: { code: 'CONSOLE_ERROR', message: 'gone' } },
    ],
  };
  for (const def of allDefs) {
    const list = samples[def.name] ?? [];
    assert.ok(list.length > 0, `${def.name} needs sample values`);
    for (const value of list) {
      const violations = checkValue(def.output.schema, value);
      assert.deepEqual(violations, [], `${def.name} sample ${JSON.stringify(value).slice(0, 60)} should validate`);
    }
  }
});

test('v0.17.0 契约：render 返回内容块（[{type:text,text}]）且无损 JSON', () => {
  for (const def of allDefs) {
    const rendered = def.output.render({}, { ok: true });
    assert.equal(isLossless(rendered), true, `${def.name} render must be lossless JSON`);
    assert.ok(Array.isArray(rendered) && rendered.length > 0, `${def.name} render must return blocks`);
    for (const block of rendered) {
      assert.equal(typeof block.text, 'string', `${def.name} block text must be string`);
    }
  }
});

test('v0.17.0 契约：Buffer 载荷归一（有效 UTF-8 → 文本；二进制 → base64:true）+ 往返无损', () => {
  // 文本路：base64 键不落
  const text = jsonSafeMemData({ ok: true, name: 'p', data: Buffer.from('hello 世界') });
  assert.deepEqual(text, { ok: true, name: 'p', data: 'hello 世界' });
  // 二进制度：base64 标志 + 解码往返逐字节相等
  const bytes = [0xff, 0xfe, 0x00, 0x01];
  const bin = jsonSafeMemData({ ok: true, name: 'p', data: Buffer.from(bytes) });
  assert.equal(bin.base64, true);
  assert.deepEqual(Buffer.from(bin.data, 'base64'), Buffer.from(bytes));
  // 归一后过值校验（schema.data = string）
  const def = allDefs.find((d) => d.name === 'mem_read');
  const violations = checkValue(def.output.schema, JSON.parse(JSON.stringify(bin)));
  assert.deepEqual(violations, []);
  // 非 Buffer 输入原样返回
  const plain = { ok: true, data: 'text' };
  assert.equal(jsonSafeMemData(plain), plain);
});

test('v0.17.0 契约：mem_read 工具端到端——Buffer 页从 execute 出来已是字符串', () => {
  // stub 池复刻 pool.read 真实行为：encoding 缺省 = Buffer（mem_read 工具面须归一）
  const { exec } = fakeExec();
  const tools = createMemTools({ memPoolFor: () => ({ read: () => ({ ok: true, name: 'b', size: 4, truncated: false, data: Buffer.from([0x61, 0x62, 0xff, 0xfe]), atime: 1 }) }) });
  const def = tools.find((d) => d.name === 'mem_read');
  const result = def.execute({ name: 'b' }, exec);
  assert.equal(result.ok, true);
  assert.equal(typeof result.data, 'string');
  assert.equal(result.base64, true); // 0xff 非有效 UTF-8 → base64 路
  assert.equal(isLossless(result), true);
});

/** 带会话上下文的 exec 桩（mem_read 须 sessionId 寻址私有空间）。 */
function fakeExec() {
  return { exec: { agent: { session: { id: 'sess-x', header: { cwd: 'D:/x' } } } } };
}
