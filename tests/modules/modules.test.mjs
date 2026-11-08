/**
 * modules.test.mjs — 子模块开关板单测（v0.12.0，纯函数 + 临时文件持久化）。
 *
 * 覆盖 ↔ 设计条款对照：
 *   1  缺省全开；parseModuleStates 非对象 → 全缺省零告警
 *   2  合法布尔收、未知键/非法类型进 invalid（响亮忽略，状态保缺省）
 *   3  isModuleName 名称守卫（动作面 key 校验用）
 *   4  loadModuleStates fail-open：路径缺省=纯内存；文件缺失=缺省起+loaded:false
 *   5  loadModuleStates：合法文件装载 + 非法键诊断
 *   6  saveModuleStates：原子写 + 读回一致 + 损坏文件自愈（save 重建）
 *   7  saveModuleStates：logDir 未配置（path undefined）= 不持久化返回 false
 *
 * 运行：`node --test "tests/modules/*.test.mjs"`。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MODULE_NAMES, MODULE_LABELS, defaultModuleStates, isModuleName,
  parseModuleStates, loadModuleStates, saveModuleStates,
} from '../../dist/governance/modules.js';

const tmp = mkdtempSync(join(tmpdir(), 'agentos-modules-test-'));
const statePath = join(tmp, 'agentos-modules.json');

test('缺省全开；非对象输入 → 全缺省且无 invalid（静默零告警）', () => {
  const d = defaultModuleStates();
  assert.deepEqual(Object.keys(d).sort(), [...MODULE_NAMES].sort());
  for (const n of MODULE_NAMES) assert.equal(d[n], true, `缺省 ${n}=true`);
  assert.ok(MODULE_LABELS.gateway, 'labels 齐全');
  for (const bad of [null, undefined, 42, 'x', [], ['gateway']]) {
    const r = parseModuleStates(bad);
    assert.equal(r.invalid.length, 0, `非对象 ${JSON.stringify(bad)} 不报 invalid`);
    for (const n of MODULE_NAMES) assert.equal(r.states[n], true);
  }
});

test('合法布尔收；未知键/非法类型响亮忽略（进 invalid，状态保缺省）', () => {
  const r = parseModuleStates({ gateway: false, sentinel: false, budget: true, bogus: true, mem: 'yes' });
  assert.equal(r.states.gateway, false);
  assert.equal(r.states.sentinel, false);
  assert.equal(r.states.budget, true);
  assert.deepEqual(r.invalid.sort(), ['bogus', 'mem']);
  assert.equal(r.states.mem, true, '非法类型保缺省');
});

test('isModuleName 名称守卫', () => {
  assert.equal(isModuleName('gateway'), true);
  assert.equal(isModuleName('Gateway'), false);
  assert.equal(isModuleName('nope'), false);
  assert.equal(isModuleName(null), false);
  assert.equal(isModuleName(42), false);
});

test('loadModuleStates fail-open：纯内存 / 文件缺失', () => {
  const mem = loadModuleStates(undefined);
  assert.equal(mem.path, undefined);
  assert.equal(mem.loaded, false);
  assert.equal(saveModuleStates(mem), false, '纯内存态 save 直接 false');

  const missing = loadModuleStates(join(tmp, 'no-such-dir', 'x.json'));
  assert.equal(missing.loaded, false);
  for (const n of MODULE_NAMES) assert.equal(missing.states[n], true, '缺失 → 缺省全开');
});

test('loadModuleStates：合法文件装载 + 非法键诊断', () => {
  writeFileSync(statePath, JSON.stringify({ modules: { gateway: false, junk: 1 } }), 'utf8');
  const s = loadModuleStates(statePath);
  assert.equal(s.loaded, true);
  assert.equal(s.states.gateway, false);
  assert.deepEqual(s.invalid, ['junk']);
  const dirty = loadModuleStates(statePath);
  assert.equal(dirty.states.sentinel, true, '未提及的模块保缺省');
});

test('saveModuleStates：原子写 + 读回一致 + 损坏文件自愈', () => {
  const store = loadModuleStates(statePath);
  store.states.taskmgr = false;
  store.states.discipline = false;
  assert.equal(saveModuleStates(store), true);
  const round = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual(round, { modules: { ...defaultModuleStates(), taskmgr: false, discipline: false, gateway: false } });

  writeFileSync(statePath, '{broken json', 'utf8');
  const healed = loadModuleStates(statePath);
  assert.equal(healed.loaded, false, '损坏 → 缺省起');
  healed.states.gateway = true;
  assert.equal(saveModuleStates(healed), true, 'save 自愈重建文件');
  assert.equal(loadModuleStates(statePath).loaded, true);
});

test('saveModuleStates：目录不存在自动创建', () => {
  const deep = join(tmp, 'a', 'b', 'agentos-modules.json');
  const store = loadModuleStates(deep);
  assert.equal(saveModuleStates(store), true);
  assert.equal(loadModuleStates(deep).loaded, true);
});

after(() => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
});
