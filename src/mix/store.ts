/**
 * mix/store.ts — 混合通道覆盖文件持久化（v0.20.0）。
 *
 * <logDir>/agentos-mix.json 存**全量**混合上游条目（与 agentos-upstreams.json 的
 * 「patch 覆盖」不同：混合上游的集合是动态的——随 dsh 侧 provider 增删而导入/清退，
 * 所以存全量而不是差量）。装载 fail-open：文件缺失/损坏/条目非法 → 逐条响亮忽略，
 * 绝不炸宿主。保存 = tmp+rename 原子写。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { MixFile, MixModelInfo, MixUpstream } from './types.js'
import { errText } from '../util/err.js'

const MIX_FILE = 'agentos-mix.json'
export const MIX_PROVIDER_ID = 'agentos-mix'
export const MIX_AUTO_MODEL_ID = 'auto'

/** 默认并发（导入新上游时；与 gateway.concurrency 缺省对齐）。 */
export const MIX_DEFAULT_CONCURRENCY = 4
/** 并发上限（防手滑打爆本机）。 */
export const MIX_MAX_CONCURRENCY = 64

export function mixOverridePath(logDir?: string): string | undefined {
  return typeof logDir === 'string' && logDir !== '' ? logDir + '/' + MIX_FILE : undefined
}

/** 模型列表消毒（非对象/缺 id 丢弃；name 缺省回退 id）。 */
export function sanitizeModels(raw: unknown): MixModelInfo[] {
  if (!Array.isArray(raw)) return []
  const out: MixModelInfo[] = []
  for (const m of raw) {
    if (m === null || typeof m !== 'object') continue
    const e = m as Record<string, unknown>
    if (typeof e['id'] !== 'string' || e['id'] === '') continue
    const entry: MixModelInfo = {
      id: e['id'],
      name: typeof e['name'] === 'string' && e['name'] !== '' ? e['name'] : e['id'],
    }
    if (typeof e['contextWindow'] === 'number' && Number.isFinite(e['contextWindow'])) entry.contextWindow = e['contextWindow']
    if (typeof e['maxTokens'] === 'number' && Number.isFinite(e['maxTokens'])) entry.maxTokens = e['maxTokens']
    out.push(entry)
  }
  return out
}

/** 条目消毒（fail-open 纪律：非法条目整条拒收并给出原因）。 */
export function sanitizeUpstream(raw: unknown): { entry?: MixUpstream; error?: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'not an object' }
  const e = raw as Record<string, unknown>
  if (typeof e['provider'] !== 'string' || e['provider'] === '') return { error: 'provider missing' }
  const concurrency = e['concurrency']
  const entry: MixUpstream = {
    provider: e['provider'],
    displayName: typeof e['displayName'] === 'string' && e['displayName'] !== '' ? e['displayName'] : e['provider'],
    baseUrl: typeof e['baseUrl'] === 'string' ? e['baseUrl'] : null,
    models: sanitizeModels(e['models']),
    autoModel: typeof e['autoModel'] === 'string' && e['autoModel'] !== '' ? e['autoModel'] : null,
    concurrency: typeof concurrency === 'number' && Number.isInteger(concurrency) && concurrency >= 1
      ? Math.min(concurrency, MIX_MAX_CONCURRENCY)
      : MIX_DEFAULT_CONCURRENCY,
    enabled: e['enabled'] !== false,
  }
  return { entry }
}

export function loadMixState(path: string | undefined): {
  upstreams: Map<string, MixUpstream>;
  invalid: string[];
} {
  const out = new Map<string, MixUpstream>()
  if (path === undefined) return { upstreams: out, invalid: [] }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { upstreams: out, invalid: [] } // 不存在 = 从未导入（正常态）
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { upstreams: out, invalid: ['root not an object'] }
    }
    const obj = parsed as Record<string, unknown>
    if (obj['kind'] !== 'agentos-mix' || obj['upstreams'] === null || typeof obj['upstreams'] !== 'object' || Array.isArray(obj['upstreams'])) {
      return { upstreams: out, invalid: ['kind/upstreams shape'] }
    }
    const invalid: string[] = []
    for (const [provider, value] of Object.entries(obj['upstreams'] as Record<string, unknown>)) {
      const s = sanitizeUpstream(value)
      if (s.entry !== undefined) {
        // 文件键 = 权威 id：强制 entry.provider 对齐文件键（手改文件两者不一致时，
        // slot/选源按 Map 键建、adapter 按 entry.provider 取，不对齐会静默落默认
        // limit=1 槽——总校验 P3）。
        out.set(provider, s.entry.provider === provider ? s.entry : { ...s.entry, provider })
      } else {
        invalid.push(`${provider}: ${s.error ?? 'invalid'}`)
      }
    }
    return { upstreams: out, invalid }
  } catch (e) {
    return { upstreams: out, invalid: [errText(e)] }
  }
}

// 并发 save 串行化：两次面板保存竞态共用同一 <path>.tmp 会互相覆盖中间态
// （总校验 P3；writeChain 与 0.20.1 TEST-1 flush 串行化同款口径）。链上失败
// 不传染——每个调用方拿到自己的成败。
let saveChain: Promise<void> = Promise.resolve()

export function saveMixState(path: string | undefined, upstreams: Map<string, MixUpstream>): Promise<void> {
  const run = saveChain.then(async () => {
    if (path === undefined) throw new Error('logDir not configured — mix state cannot persist')
    const body: MixFile = { kind: 'agentos-mix', upstreams: Object.fromEntries(upstreams) }
    const tmp = path + '.tmp'
    await mkdir(dirname(path), { recursive: true }).catch(() => { /* 目录已在 */ })
    await writeFile(tmp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
  })
  saveChain = run.catch(() => { /* 链不断 */ })
  return run
}

/**
 * 导入合并（v0.20.1 D1(B)/C-4）：dsh provider 目录 × 现有 mix 表 → 新表。
 *
 * 合并口径——**provider 粒度逐字段 diff，目录缺席字段保留旧值**：
 *   - 决策字段（autoModel/concurrency/enabled）：一律保留旧值（0.20.0 既定规格）；
 *   - 目录字段（displayName/baseUrl/models）：目录**有值才刷新**（name 非空 /
 *     baseUrl 非空串 / models 消毒后非空），目录空值保留本地现值——执行宿主的
 *     目录空视图（headless 视角 / 内建占位 provider）不再把手填上游抹成
 *     models:[]/baseUrl:null（autoModel 残留指向空表 → MIX_NO_MODEL 连锁故障，
 *     2026-11-01 核验 D1(B) 实证）；
 *   - 目录消失的 provider 清退（0.20.0 既定「随 dsh 侧增删而导入/清退」语义）。
 *
 * @param list   dsh llm.listProviders() 原样数组（元素形状不信任，逐字段消毒）
 * @param prevMap 现有混合上游表（合并基准）
 * @param selfId 自身虚拟 provider id（目录中若出现则跳过；缺省 agentos-mix）
 * @returns imported 新增/更新条数；entries 合并后全表；retired 清退 provider 名单
 */
export function mergeMixImport(
  list: readonly unknown[],
  prevMap: ReadonlyMap<string, MixUpstream>,
  selfId: string = MIX_PROVIDER_ID,
): { imported: number; entries: Map<string, MixUpstream>; retired: string[] } {
  const out = new Map<string, MixUpstream>()
  const seen = new Set<string>()
  let imported = 0
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const e = raw as Record<string, unknown>
    const provider = e['id']
    if (typeof provider !== 'string' || provider === '' || provider === selfId) continue
    seen.add(provider)
    const prev = prevMap.get(provider)
    const modelsRaw = Array.isArray(e['models'])
      ? e['models']
      : typeof e['getModels'] === 'function' ? (e['getModels'] as () => unknown)() : []
    const dirModels = sanitizeModels(modelsRaw)
    const dirBaseUrl = typeof e['baseUrl'] === 'string' && e['baseUrl'] !== '' ? e['baseUrl'] : null
    const dirName = typeof e['name'] === 'string' && e['name'] !== '' ? e['name'] : null
    out.set(provider, {
      provider,
      displayName: dirName ?? prev?.displayName ?? provider,
      baseUrl: dirBaseUrl ?? prev?.baseUrl ?? null,
      models: dirModels.length > 0 ? dirModels : (prev?.models ?? []),
      autoModel: prev?.autoModel ?? null,
      concurrency: prev?.concurrency ?? MIX_DEFAULT_CONCURRENCY,
      enabled: prev?.enabled ?? true,
    })
    imported += 1
  }
  const retired: string[] = []
  for (const p of prevMap.keys()) {
    if (!seen.has(p)) retired.push(p) // 目录消失 = 清退（out 天然不含）
  }
  return { imported, entries: out, retired }
}
