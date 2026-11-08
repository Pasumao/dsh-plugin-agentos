/**
 * 上游管理（v0.19.0）：面板「上游」页栏的宿主侧支撑。
 *
 * 职责三件：
 *   1. 覆盖文件持久化：<logDir>/agentos-upstreams.json（与 agentos-modules.json
 *      同款「运行目录状态文件」先例）。面板保存 = 热改内存对象 + 落盘；启动 =
 *      读文件合并进 cfg.upstreams（在 startGateway 之前，unit 构建吃到合并值）。
 *      缺 logDir / 文件损坏 / 非法键 → fail-open（stderr 告警，不炸宿主）。
 *   2. patch 消毒与校验：面板来的 JSON 逐键白名单 + 逐域校验；**先在候选对象上
 *      验证、后落内存**（验证失败不动现值——改坏 baseUrl 不应让在途调度半途换靶）。
 *   3. 热切语义：数据面（转发路径）逐请求现读 cfg.upstreams[alias] 活对象
 *      （gateway.ts `new URL(upstream.baseUrl)` / `apiKeyOf(upstream)` /
 *      `upstreamPathOf`），字段赋值即对**新请求**生效；在途请求继续用旧值跑完。
 *      baseConcurrency 只进覆盖文件（unit 启动构建，重启生效）。
 *   密文纪律（§14.2）：内联 apiKey 只进覆盖文件与内存，绝不进
 *   stderr / status 载荷（status 只回 hasInlineKey 布尔）。0600 在 Windows
 *   不生效（AG-13 口径：libuv 忽略 mode 位，保护靠目录 ACL——见 saveUpstreamOverride）。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { GatewayConfig, UpstreamConfig } from '../types.js'
import { isSafeUpstreamAlias } from './routes.js'
import { errText } from '../util/err.js'

/** 覆盖文件名（logDir 下；与 agentos-modules.json 同目录同先例）。 */
export const UPSTREAMS_FILE = 'agentos-upstreams.json'

/** 面板可改字段（白名单）。apiKey/rewrite 显式 null = 清除该字段。 */
export interface UpstreamPatch {
  baseUrl?: string
  apiKey?: string | null
  apiKeyEnv?: string
  rewrite?: { from: string; to: string } | null
  class?: 'big' | 'little'
  defaultPriority?: 'high' | 'normal' | 'batch'
  baseConcurrency?: number
}

/** 覆盖文件形态（顶层包一层 kind，误删其它运行目录文件时不误读）。 */
interface OverrideFile {
  kind: 'agentos-upstreams'
  upstreams: Record<string, UpstreamPatch>
}

/** 面板 status 载荷的单 upstream 明细（不含任何 key 值——§14.2 脱敏）。 */
export interface UpstreamDetail {
  alias: string
  baseUrl: string
  rewrite: { from: string; to: string } | null
  apiKeyEnv: string | null
  hasInlineKey: boolean
  class: 'big' | 'little' | null
  defaultPriority: 'high' | 'normal' | 'batch' | null
  baseConcurrency: number | null
}

/** 覆盖文件路径；logDir 未配置 = null（纯内存，重启回配置文件值）。 */
export function overridePath(logDir?: string): string | null {
  return typeof logDir === 'string' && logDir !== '' ? join(logDir, UPSTREAMS_FILE) : null
}

/** 覆盖文件读面（同步——插件 apply 是同步入口，仅启动路径消费；fail-open）。 */
export function loadUpstreamOverride(
  path: string | null,
): { upstreams: Record<string, UpstreamPatch>; invalid: string[] } {
  if (path === null) return { upstreams: {}, invalid: [] }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { upstreams: {}, invalid: [] } // 不存在 = 从未改过（正常态，不算 invalid）
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { upstreams: {}, invalid: ['root not an object'] }
    }
    const obj = parsed as Record<string, unknown>
    if (obj.kind !== 'agentos-upstreams' || obj.upstreams === null || typeof obj.upstreams !== 'object' || Array.isArray(obj.upstreams)) {
      return { upstreams: {}, invalid: ['kind/upstreams shape'] }
    }
    const out: Record<string, UpstreamPatch> = {}
    const invalid: string[] = []
    for (const [alias, value] of Object.entries(obj.upstreams as Record<string, unknown>)) {
      // AG-5：原型键显式拒绝——`out[alias] =` 是普通赋值，alias=`__proto__` 会命中
      // Object.prototype 访问器改写 out 的原型（污染从加载面开始）；`constructor`
      // 虽赋值为自身属性无害，但下游 mergeUpstreamOverride 裸查会命中继承键，
      // 在加载面一并拒收，覆盖文件不落危险键。
      if (!isSafeUpstreamAlias(alias)) {
        invalid.push(`${alias}: unsafe alias (prototype-key guard)`)
        continue
      }
      const sanitized = sanitizePatch(value)
      if (sanitized.patch !== undefined) out[alias] = sanitized.patch
      else invalid.push(`${alias}: ${sanitized.error ?? 'invalid'}`)
    }
    return { upstreams: out, invalid }
  } catch (e) {
    return { upstreams: {}, invalid: [errText(e)] }
  }
}

/** patch 消毒：未知键拒绝（整体拒绝而非静默剥离——面板与宿主的键面契约要显式）。 */
export function sanitizePatch(raw: unknown): { patch?: UpstreamPatch; error?: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'patch must be an object' }
  }
  const obj = raw as Record<string, unknown>
  const ALLOWED = ['baseUrl', 'apiKey', 'apiKeyEnv', 'rewrite', 'class', 'defaultPriority', 'baseConcurrency']
  const out: UpstreamPatch = {}
  for (const key of Object.keys(obj)) {
    if (!ALLOWED.includes(key)) return { error: `unknown field: ${key}` }
  }
  if (obj.baseUrl !== undefined) {
    if (typeof obj.baseUrl !== 'string' || !isHttpUrl(obj.baseUrl)) return { error: 'baseUrl must be an http(s) URL' }
    out.baseUrl = obj.baseUrl
  }
  if (obj.apiKey !== undefined) {
    if (obj.apiKey === null) out.apiKey = null
    else if (typeof obj.apiKey === 'string' && obj.apiKey !== '') out.apiKey = obj.apiKey
    else return { error: 'apiKey must be a non-empty string or null' }
  }
  if (obj.apiKeyEnv !== undefined) {
    if (typeof obj.apiKeyEnv !== 'string' || obj.apiKeyEnv.trim() === '' || /\s/.test(obj.apiKeyEnv)) {
      return { error: 'apiKeyEnv must be a non-empty name without whitespace' }
    }
    out.apiKeyEnv = obj.apiKeyEnv
  }
  if (obj.rewrite !== undefined) {
    if (obj.rewrite === null) out.rewrite = null
    else if (isRewrite(obj.rewrite)) out.rewrite = { from: obj.rewrite.from, to: obj.rewrite.to }
    else return { error: 'rewrite must be null or { from, to } with "/"-prefixed paths' }
  }
  if (obj.class !== undefined) {
    if (obj.class !== 'big' && obj.class !== 'little') return { error: "class must be 'big' or 'little'" }
    out.class = obj.class
  }
  if (obj.defaultPriority !== undefined) {
    if (obj.defaultPriority !== 'high' && obj.defaultPriority !== 'normal' && obj.defaultPriority !== 'batch') {
      return { error: "defaultPriority must be 'high' | 'normal' | 'batch'" }
    }
    out.defaultPriority = obj.defaultPriority
  }
  if (obj.baseConcurrency !== undefined) {
    if (typeof obj.baseConcurrency !== 'number' || !Number.isFinite(obj.baseConcurrency) || !Number.isInteger(obj.baseConcurrency) || obj.baseConcurrency < 1) {
      return { error: 'baseConcurrency must be an integer >= 1' }
    }
    out.baseConcurrency = obj.baseConcurrency
  }
  return { patch: out }
}

/** 候选 upstream 校验：key 源（内联或 env 名）与 baseUrl 必须在场——§14.2 同款拒绝语义。 */
export function validateEntry(u: UpstreamConfig): string | null {
  const hasInline = typeof u.apiKey === 'string' && u.apiKey !== ''
  const hasEnv = typeof u.apiKeyEnv === 'string' && u.apiKeyEnv !== ''
  if (!hasInline && !hasEnv) return 'upstream would have no API key source (apiKey/apiKeyEnv both empty)'
  if (typeof u.baseUrl !== 'string' || !isHttpUrl(u.baseUrl)) return 'baseUrl must be an http(s) URL'
  return null
}

/** patch 落内存（调用方保证 patch 已消毒；null 字段 = 删除）。 */
export function applyPatchTo(upstream: UpstreamConfig, patch: UpstreamPatch): void {
  if (patch.baseUrl !== undefined) upstream.baseUrl = patch.baseUrl
  if (patch.apiKey !== undefined) {
    if (patch.apiKey === null) delete upstream.apiKey
    else upstream.apiKey = patch.apiKey
  }
  if (patch.apiKeyEnv !== undefined) upstream.apiKeyEnv = patch.apiKeyEnv
  if (patch.rewrite !== undefined) {
    if (patch.rewrite === null) delete upstream.rewrite
    else upstream.rewrite = { from: patch.rewrite.from, to: patch.rewrite.to }
  }
  if (patch.class !== undefined) upstream.class = patch.class
  if (patch.defaultPriority !== undefined) upstream.defaultPriority = patch.defaultPriority
  if (patch.baseConcurrency !== undefined) upstream.baseConcurrency = patch.baseConcurrency
}

/**
 * 启动合并（纯同步）：已装载的覆盖 patch 逐 alias 应用到 cfg.upstreams
 * （**原对象字段赋值**，不换对象——数据面持有的引用不变）。未知 alias 收进
 * notes（新增/删除上游只能改配置文件 + 重启，覆盖文件不背这个职责）。
 * 返回告警行（调用方逐行 stderr）。
 */
export function mergeUpstreamOverride(
  cfg: GatewayConfig,
  patches: Record<string, UpstreamPatch>,
): string[] {
  const notes: string[] = []
  for (const [alias, patch] of Object.entries(patches)) {
    // AG-5：alias 闸 + Object.hasOwn 双保险——`cfg.upstreams[alias]` 裸查走原型链，
    // `constructor` 命中 Object.prototype.constructor（applyPatchTo 会把攻击者可控
    // baseUrl/apiKey 写上构造函数对象 = 持久化原型污染 + 无鉴权转发路由）。
    if (!isSafeUpstreamAlias(alias) || !Object.hasOwn(cfg.upstreams, alias)) {
      notes.push(`upstream override skipped: ${alias} not in config (add/remove needs config file + restart)`)
      continue
    }
    const u = cfg.upstreams[alias]
    if (u === undefined) {
      notes.push(`upstream override skipped: ${alias} not in config (add/remove needs config file + restart)`)
      continue
    }
    applyPatchTo(u, patch)
    const err = validateEntry(u)
    if (err !== null) {
      // 覆盖文件把 entry 改坏了：启动期无法无损回退单字段——响亮告警，让
      // §14.2 拒绝启用兜底（该 upstream 503 UPSTREAM_FAILED 响亮失败，不炸宿主）。
      notes.push(`upstream override rejected for ${alias}: ${err} (upstream will refuse to serve until fixed)`)
    }
  }
  return notes
}

// 并发 save 串行化（同 mix/store saveMixState：两次面板保存竞态共用同一
// <path>.tmp 会互相覆盖中间态——总校验 P3；链上失败不传染，各调用方拿各自成败）。
let overrideSaveChain: Promise<void> = Promise.resolve()

/**
 * 覆盖文件原子写（tmp + rename——内联 key 只落此处，§14.2）。
 * AG-13 口径诚实化：mode 0600 仅在 POSIX 生效；Windows 上 libuv 忽略 mode 位，
 * 文件保护实际依赖目录 ACL（覆盖文件落 logDir，惯例位于用户/配置目录，继承
 * 用户级 ACL）。POSIX/Windows 均不承诺「仅 owner 可读」之外的保证——内联 key
 * 的根防线仍是「能不落盘就不落盘」（apiKeyEnv 引用形态优先）。
 */
export function saveUpstreamOverride(
  path: string | null,
  upstreams: Record<string, UpstreamPatch>,
): Promise<void> {
  const run = overrideSaveChain.then(async () => {
    if (path === null) throw new Error('logDir not configured — override cannot persist')
    const body: OverrideFile = { kind: 'agentos-upstreams', upstreams }
    const tmp = path + '.tmp'
    await mkdir(dirname(path), { recursive: true }).catch(() => { /* 目录已在 */ })
    await writeFile(tmp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
  })
  overrideSaveChain = run.catch(() => { /* 链不断 */ })
  return run
}

/** status 载荷明细（§14.2：key 值不出门——只回 env 名与 hasInlineKey 布尔）。 */
export function upstreamDetails(cfg: GatewayConfig): UpstreamDetail[] {
  return Object.entries(cfg.upstreams).map(([alias, u]) => ({
    alias,
    baseUrl: u.baseUrl,
    rewrite: u.rewrite ?? null,
    apiKeyEnv: typeof u.apiKeyEnv === 'string' && u.apiKeyEnv !== '' ? u.apiKeyEnv : null,
    hasInlineKey: typeof u.apiKey === 'string' && u.apiKey !== '',
    class: u.class ?? null,
    defaultPriority: u.defaultPriority ?? null,
    baseConcurrency: u.baseConcurrency ?? null,
  }))
}

function isHttpUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v === '') return false
  try {
    const protocol = new URL(v).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function isRewrite(v: unknown): v is { from: string; to: string } {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return typeof r.from === 'string' && r.from.startsWith('/') &&
    typeof r.to === 'string' && r.to.startsWith('/')
}
