/**
 * index.ts — dsh-plugin-agentos 插件壳（dsh 宿主接入层，TODO(host) 已落地）
 *
 * 职责（设计书 §13.1/§13.2）：
 *  1. Config：宿主传入 config 经 normalizeConfig 浅合并默认值 + §5.12 不变量
 *     机检（违规配置加载即失败——「配置错误要响亮」）；
 *  2. webServer 可选探测（`ctx.get('webServer')`）：有则注册
 *     `/agentos/status` 诊断路由（§12.3-7 语义由网关自身保证：宿主
 *     webServer 只绑回环，写操作另有 Bearer），无则只留网关自身端点；
 *  3. 生命周期走 cordis effect：网关启动失败不炸插件（§12.4 fail-open 运维级
 *     形态，降级为 status 红灯 + stderr），dispose 逆序注销路由并 drain 停机；
 *  4. standalone：startGateway 自带单例探活（§5.9），发现独立常驻进程即转
 *     client 模式（不重复监听）——插件壳无需感知两种形态。
 *
 * 零依赖纪律：对 cordis 宿主只做结构化类型声明（HostContext/WebRoute），
 * 不 import @deepseek-ai/cordis——内核与壳保持零运行时依赖。
 */
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { defaultConfig, HEALTH_PATH, normalizeConfig, PLUGIN_ID, startGateway, VERSION } from './gateway.js'
import type { GatewayConfig, StartedGateway } from './types.js'

export { defaultConfig, HEALTH_PATH, normalizeConfig, PLUGIN_ID, startGateway, VERSION } from './gateway.js'
export type { GatewayConfig, StartedGateway } from './types.js'

export const name = PLUGIN_ID
/**
 * webServer 为**可选**依赖，inject 置空（硬 `inject=['webServer']` 在没有该
 * 服务的宿主上会让 apply 永远不被执行——插件静默失效）。
 *
 * ⚠️ cordis 4 的 ctx 是代理：**任何**未进 inject 的属性访问——哪怕只为探测
 * 存在性（`ctx.webServer !== undefined`）——都直接抛
 * `cannot get property "webServer" without inject`（2026-10-11 Desktop
 * 0.2.0-rc.2 实炸，crash log dist/index.js:71）。可选依赖的官方姿势是
 * 知识库 develop/framework/service.md「必需依赖与可选依赖」+ cordis-tutorial
 * /03-services.md：不进 inject，使用点 `ctx.get(name)` 探测，无提供方时得
 * undefined，插件照常加载。desktop 宿主诊断兜底走网关自身 127.0.0.1:8391 端点。
 */
export const inject: readonly string[] = []

/** 允许 `c landscap dsh.webServer` 注入的最小结构面（cordis WebRoute 等价）。 */
export interface WebRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

/** `ctx.webServer` 消费面（register 返 disposer，重复 (kind,path) 抛错）。 */
export interface WebServerService {
  register(route: WebRoute): () => void
}

/** cordis Context 消费面：effect（自动清理副作用）+ `get` 可选服务探测。 */
export interface HostContext {
  effect(callback: () => void | Promise<void> | (() => unknown) | Promise<() => unknown>): unknown
  /**
   * 按名读服务而不要求 inject：无提供方时得 undefined（cordis 4
   * `ctx.get(name, strict?)`）。直接属性访问会抛 without-inject 错，
   * 可选依赖只能经此探测（知识库 develop/framework/service.md）。
   */
  get(name: string): unknown
}

/** 诊断端点路径（宿主 webServer 侧；不在 dsh 认证墙内，自行限定只读）。 */
export const STATUS_PATH = '/agentos/status'

const stderr = (line: string): void => { process.stderr.write(`[agentos] ${line}\n`) }

/** 拉网关自健康（127.0.0.1:port/__agentos/health），失败归一为 null。 */
function fetchHealth(port: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: HEALTH_PATH, method: 'GET', timeout: 1000 }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) }
        catch { resolve(null) }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
    req.end()
  })
}

/**
 * apply — cordis 插件入口。返回 void；一切清理注册进 ctx.effect
 * （cordis 卸载/热替换时自动逆序执行，含 drain：停收新 → 等在途 → close）。
 */
export function apply(ctx: HostContext, config: unknown): void {
  const cfg: GatewayConfig = normalizeConfig(config)

  // ---- 网关内核启动（失败降级不炸宿主，§12.4）----
  let gw: StartedGateway | null = null
  const started: Promise<StartedGateway | null> = startGateway(cfg)
    .then((g) => {
      gw = g
      stderr(`gateway ${g.mode} on port ${g.port} (mode=${cfg.gateway.mode}, plugin=${name} v${VERSION})`)
      return g
    })
    .catch((e: unknown) => {
      stderr(`gateway failed to start: ${String((e as Error)?.message ?? e)} — degraded (§12.4), see /agentos/status`)
      return null
    })

  // ---- /agentos/status 诊断路由（只读；仅当宿主提供 webServer 服务时注册）----
  const ws = ctx.get('webServer') as WebServerService | undefined
  if (!ws) {
    stderr('no webServer service (desktop host) — /agentos/status not mounted; diagnostics at gateway endpoints instead')
  }
  const unregister: (() => void) | null = ws
    ? ws.register({
    kind: 'exact',
    path: STATUS_PATH,
    handler: async (_req, res) => {
      const writeJson = (status: number, body: unknown): void => {
        if (res.headersSent) { try { res.end() } catch { /* 忽略 */ } return }
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const g = gw ?? await started.catch(() => null)
      if (!g) {
        writeJson(503, { ok: false, plugin: name, version: VERSION, degraded: true, reason: 'gateway failed to start (§12.4 fail-open): provider 可直连上游' })
        return
      }
      const health = g.mode === 'primary' ? await fetchHealth(g.port) : await fetchHealth(g.port)
      if (!health) {
        writeJson(502, { ok: false, plugin: name, version: VERSION, mode: g.mode, port: g.port, reason: 'gateway health probe failed' })
        return
      }
      writeJson(200, { ok: true, plugin: name, version: VERSION, shellMode: g.mode, gateway: health })
    },
  })
  : null

  // ---- effect 生命周期：注销路由 → drain 停机（§13.2，逆序由 cordis 保证）----
  ctx.effect(() => {
    return async () => {
      if (unregister) { try { unregister() } catch { /* 已被宿主先行卸载 */ } }
      const g = gw ?? await started.catch(() => null)
      if (g) await g.close().catch(() => { /* 尽力而为 */ })
    }
  })
}
