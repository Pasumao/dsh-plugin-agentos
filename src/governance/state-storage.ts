/**
 * state-storage.ts — 结构化状态的官方 storageDomain 通道（P2-5，v0.21.2 后批）。
 *
 * 官方依据（kb/site/reference/subsystems/storage.md + dsh-storage-domain
 * 0.2.1-rc.5 lib/index.js 实核）：
 *   - 消费方经 `ctx.storageDomain.open(spec)` 打开已声明领域；读取同步
 *     （table.get/entries/keys/size、global.get），写入逐领域写链排队、
 *     先后端持久化再更新内存再发 domain/changed；Domain.close()  drain 写链。
 *   - open 的运行时校验只调 `tableSpec.valueSchema.parse(raw)` /
 *     `global.schema.parse(snapshot.global)`（parseRecord 实证）——schema 是
 *     **结构面**（有 parse 即可），本插件零运行时依赖纪律下以既有消毒函数
 *     手写 parse 包装，不 import zod / dsh-storage-domain。
 *   - 领域/表名须匹配 UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/（dsh-storage 实证）。
 *   - 权威数据用缺省 invalidRecords（坏记录 → 整个 open 拒 invalid-record）
 *     ——本壳捕获后 fail-open 回退自写文件通道（§12.4 绝不炸宿主）。
 *   - global slot 以 null 为「从未写入」哨兵，schema 不得接受 null。
 *
 * 迁移策略（官方 CUA 授权存储先例：旧来源只在首次访问导入一次）：
 *   - 每领域带一个 global「已初始化」标记（initial = {initialized:false}）。
 *     首次 attach：标记未置位 → 把自写文件基线一次性导入领域并置位标记；
 *     旧文件**保留不删**（保守口径），且此后每次保存继续镜像写旧文件——
 *     宿主日后撤掉 storage 服务时回退读到的仍是新鲜数据。
 *   - 标记已置位 → 领域快照是权威（可能比旧文件新），壳层就地 reconcile。
 *   - 三领域各自独立 open：一个损坏（invalid-record/version-mismatch/
 *     malformed-medium）只降级它自己，其余照常（官方「其他单元隔离」口径）。
 *
 * 密钥卫生（AG-13 口径不降级）：upstreams 覆盖含内联 apiKey / apiKeyEnv 引用。
 * storage 介质的访问控制由后端与其目录决定（JSON 后端落 $DSH_HOME/storages，
 * 用户级目录 ACL），与自写文件落 logDir 的保护等级同源——Windows 下 0600
 * 本就不生效（libuv 忽略 mode 位），根防线仍是「apiKeyEnv 引用优先、能不落
 * 内联明文就不落」。本通道不承诺超出官方介质自身的访问控制保证。
 */
import { sanitizePatch } from '../upstream/upstream-admin.js'
import type { UpstreamPatch } from '../upstream/upstream-admin.js'
import { sanitizeUpstream } from '../mix/store.js'
import type { MixUpstream } from '../mix/types.js'
import { MODULE_NAMES, parseModuleStates } from './modules.js'
import type { ModuleStates } from './modules.js'
import { isSafeUpstreamAlias } from '../upstream/routes.js'

// ---------- 官方服务结构面（零依赖：不 import @deepseek-ai/*，按实核形状声明） ----------

/** 记录 schema 结构面：官方运行时只调 parse（失败抛错 → invalid-record）。 */
export interface RecordSchema {
  parse(raw: unknown): unknown
}

/** 领域声明结构面（DomainSpec 的运行时消费子集；descriptorOf 只投影这些字段）。 */
export interface StateDomainSpec {
  readonly name: string
  readonly version: number
  readonly tables: Record<string, { valueSchema: RecordSchema }>
  readonly global?: { schema: RecordSchema; initial: unknown }
}

/** 打开领域后的表句柄结构面（KvTable 消费子集）。 */
export interface StorageKvTable {
  get(key: string): unknown
  entries(): IterableIterator<[string, unknown]>
  keys(): IterableIterator<string>
  readonly size: number
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}

/** 打开领域句柄结构面（Domain 消费子集）。 */
export interface StorageDomainHandle {
  readonly name: string
  readonly global: { get(): unknown; set(value: unknown): Promise<void> }
  table(name: string): StorageKvTable
  close(): Promise<void>
}

/** ctx.storageDomain 服务结构面（DomainFacility 消费子集）。 */
export interface StorageDomainFacility {
  open(spec: StateDomainSpec): Promise<StorageDomainHandle>
}

/** 从宿主服务探测结果收窄出 facility（形状漂移 → undefined，fail-open）。 */
export function asStorageFacility(svc: unknown): StorageDomainFacility | undefined {
  if (svc === null || typeof svc !== 'object') return undefined
  const open = (svc as { open?: unknown }).open
  return typeof open === 'function' ? (svc as StorageDomainFacility) : undefined
}

// ---------- 记录 schema（既有消毒函数的严格 parse 包装；坏值抛错 = 官方损坏隔离） ----------

function fail(what: string, reason: string): never {
  throw new Error(`${what}: ${reason}`)
}

/** upstream 覆盖 patch schema（sanitizePatch 白名单 + 逐域校验；未知键整体拒绝）。 */
export const upstreamPatchSchema: RecordSchema = {
  parse(raw: unknown): UpstreamPatch {
    const s = sanitizePatch(raw)
    if (s.patch === undefined) fail('upstream patch', s.error ?? 'invalid')
    return s.patch
  },
}

/** 混合上游条目 schema（sanitizeUpstream fail-open 消毒的严格态）。 */
export const mixUpstreamSchema: RecordSchema = {
  parse(raw: unknown): MixUpstream {
    const s = sanitizeUpstream(raw)
    if (s.entry === undefined) fail('mix upstream', s.error ?? 'invalid')
    return s.entry
  },
}

/**
 * 模块开关状态 schema：已知键仅收 boolean、未知键拒绝（parseModuleStates 的
 * invalid 通道在此升级为抛错——权威数据的损坏隔离口径）；缺键回缺省（前向
 * 兼容：日后扩模块时旧记录仍可读）。拒绝 null/非对象（global 哨兵纪律同源）。
 */
export const moduleStatesSchema: RecordSchema = {
  parse(raw: unknown): ModuleStates {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('module states', 'not an object')
    const parsed = parseModuleStates(raw)
    if (parsed.invalid.length > 0) fail('module states', `invalid keys: ${parsed.invalid.join(', ')}`)
    return parsed.states
  },
}

/** 初始化标记值（global slot；null 是介质「从未写入」哨兵，schema 拒绝 null）。 */
export interface InitMarker {
  initialized: boolean
  importedAt: number
}

export const INIT_MARKER_INITIAL: InitMarker = { initialized: false, importedAt: 0 }

export const initMarkerSchema: RecordSchema = {
  parse(raw: unknown): InitMarker {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('init marker', 'not an object')
    const o = raw as Record<string, unknown>
    if (typeof o['initialized'] !== 'boolean') fail('init marker', 'initialized must be boolean')
    return { initialized: o['initialized'], importedAt: typeof o['importedAt'] === 'number' ? o['importedAt'] : 0 }
  },
}

// ---------- 领域声明（version 1；single 布局 = 整单元一份文档，权威数据缺省拒绝坏记录） ----------

const globalSpec = { schema: initMarkerSchema, initial: INIT_MARKER_INITIAL }

/** 直连上游覆盖（agentos-upstreams.json 的领域态；键 = alias，值 = patch）。 */
export const UPSTREAMS_DOMAIN_SPEC: StateDomainSpec = {
  name: 'agentos_upstreams',
  version: 1,
  tables: { overrides: { valueSchema: upstreamPatchSchema } },
  global: globalSpec,
}

/** 混合通道全量表（agentos-mix.json 的领域态；键 = provider，值 = 全量条目）。 */
export const MIX_DOMAIN_SPEC: StateDomainSpec = {
  name: 'agentos_mix',
  version: 1,
  tables: { upstreams: { valueSchema: mixUpstreamSchema } },
  global: globalSpec,
}

/** 子模块开关板（agentos-modules.json 的领域态；单记录键 'states'）。 */
export const MODULES_DOMAIN_SPEC: StateDomainSpec = {
  name: 'agentos_modules',
  version: 1,
  tables: { states: { valueSchema: moduleStatesSchema } },
  global: globalSpec,
}

export const MODULES_STATES_KEY = 'states'

// ---------- 领域操作助手 ----------

/** 领域是否已完成首次导入（global 标记；读面同步）。 */
export function isInitialized(domain: StorageDomainHandle): boolean {
  const g = domain.global.get()
  return g !== null && typeof g === 'object' && (g as { initialized?: unknown }).initialized === true
}

/** 置位初始化标记（首次导入成功后调用；走写链持久化）。 */
export function markInitialized(domain: StorageDomainHandle): Promise<void> {
  return domain.global.set({ initialized: true, importedAt: Date.now() } satisfies InitMarker)
}

/** 表快照 → Map（同步读面；返回存储对象本身，消费方不得就地修改）。 */
export function readTable(table: StorageKvTable): Map<string, unknown> {
  return new Map(table.entries())
}

/**
 * 全量同步一张表到目标键值集（diff：删缺席键、put 新增/变更键）。所有操作
 * 排进同一条领域写链（官方托管串行化），Promise.all 汇总成败——任一后端写
 * 被拒即整体 reject（调用方按既有 persist-FAILED 语义处置）。逐记录原子，
 * 中断可能部分应用（官方口径；重启后以领域快照为准 reconcile）。
 */
export async function syncTable(table: StorageKvTable, next: ReadonlyMap<string, unknown>): Promise<void> {
  const ops: Array<Promise<unknown>> = []
  for (const key of [...table.keys()]) {
    if (!next.has(key)) ops.push(table.delete(key))
  }
  for (const [key, value] of next) {
    const cur = table.get(key)
    if (cur === undefined || JSON.stringify(cur) !== JSON.stringify(value)) ops.push(table.put(key, value))
  }
  await Promise.all(ops)
}

// ---------- 领域快照 → 壳层内存态的消毒读面（与自写文件装载同口径） ----------

/** upstreams 领域快照 → patch 表（AG-5 原型键闸 + sanitizePatch 逐条；坏条目响亮跳过）。 */
export function readUpstreamPatches(domain: StorageDomainHandle): { patches: Record<string, UpstreamPatch>; invalid: string[] } {
  const patches: Record<string, UpstreamPatch> = {}
  const invalid: string[] = []
  for (const [alias, raw] of readTable(domain.table('overrides'))) {
    if (!isSafeUpstreamAlias(alias)) {
      invalid.push(`${alias}: unsafe alias (prototype-key guard)`)
      continue
    }
    const s = sanitizePatch(raw)
    if (s.patch !== undefined) patches[alias] = s.patch
    else invalid.push(`${alias}: ${s.error ?? 'invalid'}`)
  }
  return { patches, invalid }
}

/** mix 领域快照 → 全量表（文件键 = 权威 id：entry.provider 强制对齐，同 loadMixState）。 */
export function readMixUpstreams(domain: StorageDomainHandle): { upstreams: Map<string, MixUpstream>; invalid: string[] } {
  const upstreams = new Map<string, MixUpstream>()
  const invalid: string[] = []
  for (const [provider, raw] of readTable(domain.table('upstreams'))) {
    const s = sanitizeUpstream(raw)
    if (s.entry !== undefined) {
      upstreams.set(provider, s.entry.provider === provider ? s.entry : { ...s.entry, provider })
    } else {
      invalid.push(`${provider}: ${s.error ?? 'invalid'}`)
    }
  }
  return { upstreams, invalid }
}

/** modules 领域快照 → 开关态（单记录 'states'；缺席 = 全缺省，响亮告警由调用方记）。 */
export function readModuleStates(domain: StorageDomainHandle): ModuleStates | undefined {
  const raw = domain.table('states').get(MODULES_STATES_KEY)
  if (raw === undefined) return undefined
  const parsed = parseModuleStates(raw)
  return parsed.states
}

/** 模块开关全量值（导入用；只取注册表键，防杂键进介质）。 */
export function moduleStatesRecord(states: ModuleStates): ModuleStates {
  const out = {} as ModuleStates
  for (const n of MODULE_NAMES) out[n] = states[n]
  return out
}