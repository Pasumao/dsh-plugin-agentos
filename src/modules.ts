/**
 * modules.ts — 子模块开关板（v0.12.0：面板可视化开关的宿主状态机）。
 *
 * 职责：agentos 七个子模块（gateway/taskmgr/console/mem/sentinel/discipline/budget）
 * 的运行时启停状态 + 跨重启持久化（<logDir>/agentos-modules.json，temp+rename 原子写）。
 * 壳层（index.ts）在各消费点直读状态（tick 门控/工具门控/池门控/闸门门控），
 * 面板经 /agentos/tasks/action 的 module-on/module-off 动作改状态。
 *
 * 语义（与 §12.4 fail-open 同哲学）：
 *   - 全开 = 缺省（文件缺失/损坏/非法键 → 响亮忽略回缺省，绝不因开关板炸宿主）；
 *   - 持久化失败只返回 false（stderr 告警），不阻断切换本身（重启后回旧态可接受）；
 *   - gateway 项 = 网关管理员开关的持久镜像（gateway.setEnabled 的启动态应用）。
 *
 * 零依赖纪律：仅 node: 内置（fs/path）；不 import 内核其他模块。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 子模块名注册表（扩模块 = 只增不改；面板 chip 按此渲染）。 */
export const MODULE_NAMES = ['gateway', 'taskmgr', 'console', 'mem', 'sentinel', 'discipline', 'budget'] as const;

/** 子模块名。 */
export type ModuleName = (typeof MODULE_NAMES)[number];

/** 全模块启停状态（true = 启用）。 */
export type ModuleStates = Record<ModuleName, boolean>;

/** 面板显示名（中文短标签；客户端 hard-code 同值，此处供 status/日志用）。 */
export const MODULE_LABELS: Record<ModuleName, string> = {
  gateway: '调度网关',
  taskmgr: 'AgentOS 面板',
  console: '控制台托管',
  mem: '内存池',
  sentinel: '哨兵巡检',
  discipline: 'AGENTS 纪律段',
  budget: '预算记账',
};

/** 缺省状态：全开（未配置 = 行为与 0.11.x 完全一致）。 */
export function defaultModuleStates(): ModuleStates {
  return { gateway: true, taskmgr: true, console: true, mem: true, sentinel: true, discipline: true, budget: true };
}

/** 运行时名称守卫（动作面 key 校验用）。 */
export function isModuleName(v: unknown): v is ModuleName {
  return typeof v === 'string' && (MODULE_NAMES as readonly string[]).includes(v);
}

/**
 * 杂形 JSON → 状态归一。规则：
 *   - 非对象（含 null/数组）→ 全缺省、invalid 空（缺省静默零告警）；
 *   - 未知键 → 进 invalid（响亮忽略，防拼写错静默走缺省）；
 *   - 已知键仅收 boolean；其他类型 → 保留缺省 + 键进 invalid。
 */
export function parseModuleStates(raw: unknown): { states: ModuleStates; invalid: string[] } {
  const states = defaultModuleStates();
  const invalid: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { states, invalid };
  const o = raw as Record<string, unknown>;
  for (const [k, v] of Object.entries(o)) {
    if (!isModuleName(k)) { invalid.push(k); continue; }
    if (typeof v === 'boolean') { states[k] = v; continue; }
    invalid.push(k);
  }
  return { states, invalid };
}

/** 开关板：状态 + 持久化路径与装载诊断（壳层只读 states，诊断字段进 /agentos/status）。 */
export interface ModulesStore {
  states: ModuleStates;
  /** 持久化路径（logDir 未配置 = 纯内存，重启回缺省）。 */
  path: string | undefined;
  /** 启动装载是否成功读到文件（false = 缺文件/读失败，按缺省起）。 */
  loaded: boolean;
  /** 启动装载发现的非法键（已响亮忽略）。 */
  invalid: string[];
}

/**
 * 装载（fail-open）：文件缺失/损坏/非法 → 缺省起 + 诊断字段记录，绝不抛。
 * load 失败后 save 会尝试重建文件（下次切换即自愈）。
 * 兼容两种盘上形状：saveModuleStates 的包装形 `{ modules: {...} }`（首选）与
 * 裸 map 形 `{ gateway: true, ... }`（手编友好）——裸形仅在顶层无 modules 键时认。
 */
export function loadModuleStates(path: string | undefined): ModulesStore {
  if (path === undefined) {
    return { states: defaultModuleStates(), path: undefined, loaded: false, invalid: [] };
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const inner = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'modules' in (raw as Record<string, unknown>)
      ? (raw as Record<string, unknown>)['modules']
      : raw;
    const parsed = parseModuleStates(inner);
    return { states: parsed.states, path, loaded: true, invalid: parsed.invalid };
  } catch {
    return { states: defaultModuleStates(), path, loaded: false, invalid: [] };
  }
}

/**
 * 持久化（temp+rename 原子写；目录不存在则创建）。任何失败返回 false（壳层
 * stderr 告警 + 动作回执带 persist-failed 提示），绝不抛、绝不阻断切换。
 */
export function saveModuleStates(store: ModulesStore): boolean {
  if (store.path === undefined) return false;
  try {
    mkdirSync(dirname(store.path), { recursive: true });
    const tmp = `${store.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ modules: store.states }, null, 2) + '\n', 'utf8');
    renameSync(tmp, store.path);
    return true;
  } catch {
    return false;
  }
}
