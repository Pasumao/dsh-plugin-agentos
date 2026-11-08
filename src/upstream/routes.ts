/**
 * routes.ts — 路径寻址 + alias 注册表（设计书 §5.1 / §5.9 / §14.2，模块 B6 的 TS 移植）。
 *
 * 寻址规范（F3 定版）：`http://127.0.0.1:<port>/<upstreamId>/v1`——每 dsh provider
 * 条目 ↔ 网关 upstream 一一对应，<upstreamId> 即 provider 别名。多 upstream 同端口
 * 的分辨全部踩在这块地基上。
 *
 * 端点分类（§5.9 未知端点直通）：
 * - `POST /<upstreamId>/v1/chat/completions` → 唯一调度端点（排队 + slot + 重试通道）；
 * - 其余 `/<upstreamId>/...` → 直通转发：不占 slot、不排队、不计数，仅审计
 *   （防 /v1/models 等被吞导致 dsh 功能静默坏）；
 * - 无 <upstreamId> 前缀 / 非法形状 / 空rest → 无法寻址（UNKNOWN_ROUTE 404，
 *   由 parsePath 抛 GatewayError；health/admin 属管理面，先经 isHealthPath/isAdminPath 分流）。
 *
 * alias 注册表（§14.2 key 纪律）：apiKeyEnv 缺失/为空 → 该 upstream **拒绝启用**
 * （disabled 登记 reason，doctor 报红，不静默降级）；baseUrl 非 http(s) 同样拒绝。
 * 不可变快照：热更 = 构建新 Registry 替换引用（读侧无锁）。
 *
 * 零依赖（仅引用同仓 errors.ts）。
 */
import { UnknownRouteError } from '../errors.js';
import type { ParsedPath, UpstreamConfig } from '../types.js';

/** 调度端点（相对 upstream 根路径）。 */
export const SCHEDULED_PATH = '/v1/chat/completions';

/** 供单例探活用（gateway 模块）：health 端点与自标识。 */
export const HEALTH_PATH = '/__agentos/health';

/** 插件自标识（§5.9 单例探活的识别面）。单一事实来源：gateway.ts 从本模块导入。 */
export const PLUGIN_ID = 'dsh-plugin-agentos'

/**
 * 管理面路径（gateway.ts 实际实现的路由：/scheduler/stats 只读无鉴权 +
 * /drain 写操作要回环+Bearer）。JS 版另有 /scheduler/self、/scheduler/admin/*
 * 路径，TS 版按 gateway.ts 实际接线对齐（0.2.2 前此处曾列 JS 版路径）。
 */
export const ADMIN_PATHS: readonly string[] = Object.freeze([
  '/scheduler/stats',
  '/drain',
]);

/** upstreamId 合法形状：kebab/snake/字母数字，首字符为字母数字（防路径注入与 `..`）。 */
const UPSTREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * alias 安全闸（AG-5 活路径统一入口）。UPSTREAM_ID_RE 拒 `__proto__`（`_` 首字符
 * 不合法）等形状；但 `constructor`/`prototype` 形状合法却会命中 Object.prototype
 * 继承键——`cfg.upstreams['constructor']` 裸查拿到构造函数对象后 applyPatchTo 写
 * 其字段 = 进程级原型污染 + 无鉴权转发路由（覆盖文件还能持久化），在此显式拒绝。
 * 注：本闸只挡**继承键命中的裸查**；数据面对 URL 原始串的查找另有 Object.hasOwn
 * 双保险（gateway.ts），配置层 normalizeConfig 面向运营者不在本闸职责内。
 */
export function isSafeUpstreamAlias(alias: string): boolean {
  return UPSTREAM_ID_RE.test(alias) && alias !== 'constructor' && alias !== 'prototype';
}

/** 完整路由分类（契约 ParsedPath 的超集：补 health / admin / unknown 三类管理面结果）。 */
export type RouteResult =
  | ParsedPath
  | { kind: 'health' }
  | { kind: 'admin' }
  | { kind: 'unknown' };

/** 启用成功的 upstream 条目：配置 + 解析后的 key（key 只在内存，绝不落审计/日志）。 */
export interface ResolvedUpstream extends UpstreamConfig {
  /** 归一（小写）后的 alias。 */
  readonly id: string;
  /** process.env[apiKeyEnv] 的解析结果（启用前提：非空）。 */
  readonly apiKey: string;
}

/** 拒绝启用的登记项（§14.2：拒绝启用，doctor 报红，不静默降级）。 */
export interface DisabledUpstream {
  readonly reason: 'invalid-alias' | 'missing-api-key-env' | 'invalid-base-url';
  /** 仅 missing-api-key-env 时记录 env 名（名字可落盘，值绝不可以）。 */
  readonly apiKeyEnv: string | null;
}

/**
 * alias 注册表：upstreamId（小写 alias）→ 运行时条目。
 */
export class UpstreamRegistry {
  readonly entries: ReadonlyMap<string, ResolvedUpstream>;
  readonly disabled: ReadonlyMap<string, DisabledUpstream>;

  /** @param upstreams §14 的 `upstreams` 映射（alias → 条目）。 */
  constructor(upstreams: Record<string, UpstreamConfig> = {}) {
    const entries = new Map<string, ResolvedUpstream>();
    const disabled = new Map<string, DisabledUpstream>();
    for (const [alias, raw] of Object.entries(upstreams)) {
      const id = alias.toLowerCase();
      if (!UPSTREAM_ID_RE.test(alias)) {
        disabled.set(id, { reason: 'invalid-alias', apiKeyEnv: null });
        continue;
      }
      // §14.2/§29.4-15 启用判定：内联 apiKey 或多 key（apiKeyEnvs ?? [apiKeyEnv]）
      // 任一有值即可；apiKey 字段存首个可用值（多 key 轮转在网关侧 KeyPool 逐
      // key 解析，注册表只承载 doctor/registry 语义，值只在内存）。
      const inlineKey = typeof raw.apiKey === 'string' && raw.apiKey !== '' ? raw.apiKey : '';
      const envNames = raw.apiKeyEnvs
        ?? (typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv !== '' ? [raw.apiKeyEnv] : []);
      let firstKey = inlineKey;
      if (firstKey === '') {
        for (const n of envNames) {
          const v = process.env[n];
          if (typeof v === 'string' && v !== '') { firstKey = v; break; }
        }
      }
      if (firstKey === '') {
        // §14.2 拒绝启用：key 全缺即该 upstream 不进 entries（resolve 不到）。
        disabled.set(id, { reason: 'missing-api-key-env', apiKeyEnv: envNames[0] ?? null });
        continue;
      }
      const base = String(raw.baseUrl ?? '').replace(/\/+$/, '');
      if (base === '' || !/^https?:\/\//.test(base)) {
        disabled.set(id, { reason: 'invalid-base-url', apiKeyEnv: null });
        continue;
      }
      entries.set(id, { ...raw, id, apiKey: firstKey });
    }
    this.entries = entries;
    this.disabled = disabled;
  }

  /** 契约方法：alias → 配置条目（含 apiKey 的 ResolvedUpstream，未启用返回 undefined）。 */
  resolve(alias: string): ResolvedUpstream | undefined {
    return this.entries.get(alias.toLowerCase());
  }

  /** 契约方法：该 alias 是否已启用（不在 disabled 也不缺 entry）。 */
  enabled(alias: string): boolean {
    return this.entries.has(alias.toLowerCase());
  }

  /** doctor 用：全部 alias 的启用状态（reason 摘要，不含 key）。 */
  snapshot(): { enabled: string[]; disabled: Record<string, string> } {
    const disabled: Record<string, string> = {};
    for (const [k, v] of this.disabled) disabled[k] = v.reason;
    return { enabled: [...this.entries.keys()], disabled };
  }

  /**
   * 契约方法：解析请求路径为 ParsedPath。
   *
   * 语义差异说明（相对 JS 版）：JS parsePath 用 `{kind:'unknown'|'health'|'admin'}`
   * 表达不可寻址路径；契约 ParsedPath 只有 'upstream'|'passthrough' 两类，故本方法对
   * 不可寻址路径（非 upstream 形状 / 空 rest / health / admin）**抛
   * UnknownRouteError**（→ 404，§5.12 不可重试）。管理面路径请先经
   * isHealthPath / isAdminPath 分流，或用 parseRoute 取完整分类。
   *
   * @param pathname URL pathname（查询串之前的部分）
   * @returns scheduled → { kind:'upstream', alias, rest }；
   *          其余合法形状 → { kind:'passthrough', alias, rest }（§5.9 直通）。
   */
  parsePath(pathname: string): ParsedPath {
    const route = this.parseRoute(pathname);
    if (route.kind === 'upstream' || route.kind === 'passthrough') {
      const p: ParsedPath = { kind: route.kind, rest: route.rest };
      // exactOptionalPropertyTypes：alias 仅在存在时赋值。
      if (route.alias !== undefined) return { kind: route.kind, alias: route.alias, rest: route.rest };
      return p;
    }
    throw new UnknownRouteError(pathname);
  }

  /** 完整分类（与 JS parsePath 逐语义对应，含 health / admin / unknown）。 */
  parseRoute(pathname: string): RouteResult {
    if (pathname === HEALTH_PATH) return { kind: 'health' };
    if (isAdminPath(pathname)) return { kind: 'admin' };
    const m = /^\/([^/]+)(\/.*)?$/.exec(pathname);
    if (m === null) return { kind: 'unknown' };
    const rawId: string = m[1] ?? '';
    const rest: string = m[2] ?? '';
    if (!UPSTREAM_ID_RE.test(rawId)) return { kind: 'unknown' };
    const upstreamId = rawId.toLowerCase();
    if (rest === SCHEDULED_PATH) {
      return { kind: 'upstream', alias: upstreamId, rest };
    }
    // 空 rest（正好打到 /<upstreamId>）没有可转发语义，视为未知。
    if (rest === '') return { kind: 'unknown' };
    return { kind: 'passthrough', alias: upstreamId, rest };
  }
}

/** health 端点判定（gateway 分流用）。 */
export function isHealthPath(pathname: string): boolean {
  return pathname === HEALTH_PATH;
}

/** 管理面路径判定（gateway 分流用）。 */
export function isAdminPath(pathname: string): boolean {
  return ADMIN_PATHS.includes(pathname);
}
