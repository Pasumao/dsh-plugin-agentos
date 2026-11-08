#!/usr/bin/env node
/**
 * gateway/index.ts — standalone CLI 入口（§13.4 独立进程开关）
 *
 * 用法：
 *   node dist/gateway/index.js --config <config.json> [--log-dir <dir>] [--port <n>]
 *   DS_KEY='<json>' node dist/gateway/index.js          # 配置亦可经环境变量注入
 *
 * 行为：normalizeConfig → startGateway；stderr 打印模式与 pid；
 * admin token 未显式配置时由 startGateway 自动生成并落 `gateway-token.txt`
 * （§14.2 密文纪律：token 只进 stderr 与运行目录文件，不进审计流）。
 *
 * 零依赖（只 import node: 内置模块与本包 gateway/core.js——v0.20.7 结构批前为单文件 gateway.js）。
 */
import { readFile, mkdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { normalizeConfig, startGateway, PLUGIN_ID, VERSION } from './core.js'
import { errText } from '../util/err.js'

/** CLI 主流程（可测试入口；`node dist/gateway/index.js` 时自动执行）。 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = [...argv]
  const argOf = (flag: string): string | undefined => {
    const i = args.indexOf(flag)
    return i !== -1 ? args[i + 1] : undefined
  }

  // ---- 配置来源：--config 文件 > DS_KEY env（JSON 字符串）> 空对象 ----
  // DS_KEY 双语义（P3 提示词诚实化）：它同时是 upstream 缺省的 apiKeyEnv **名**
  //（配置未给 key 时网关按名字读本环境变量取值）。作为 config 注入通道时若装的
  // 是裸 API key 值（非 JSON），JSON.parse 会炸——降级为空配置 + stderr 警告。
  // 旧警告「treating as plain API key」是谎言：key 值被整体丢弃，且它占用了
  // apiKeyEnv 名通道（以 key 值当变量名，缺省 upstream 永远解析不到）。
  let raw: unknown = {}
  const configPath = argOf('--config')
  if (configPath !== undefined) {
    const path = isAbsolute(configPath) ? configPath : resolve(process.cwd(), configPath)
    raw = JSON.parse(await readFile(path, 'utf8'))
  } else if (typeof process.env.DS_KEY === 'string' && process.env.DS_KEY.trim() !== '') {
    try {
      raw = JSON.parse(process.env.DS_KEY)
    } catch (e: unknown) {
      process.stderr.write(`[agentos] DS_KEY env is not valid JSON config (${errText(e)}) — ignoring it entirely (NOT used as an API key: DS_KEY is also the default apiKeyEnv variable *name*, and a bare key value here would poison that lookup). Start with --config <json file> instead\n`)
      raw = {}
    }
  }

  const logDir = argOf('--log-dir') ?? process.cwd()
  await mkdir(logDir, { recursive: true })

  const overrides: Record<string, unknown> = isObj(raw) ? { ...raw } : {}
  overrides['logDir'] = logDir
  const portOverride = argOf('--port')
  if (portOverride !== undefined && Number.isFinite(Number(portOverride))) overrides['port'] = Number(portOverride)

  const cfg = normalizeConfig(overrides)
  const gw = await startGateway(cfg)
  process.stderr.write(`[agentos] gateway ${gw.mode} on port ${gw.port} (mode=${cfg.gateway.mode}, plugin=${PLUGIN_ID} v${VERSION}, pid=${process.pid})\n`)

  let shuttingDown = false
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    await gw.close().catch(() => { /* 尽力而为 */ })
    process.exit(0)
  }
  process.on('SIGINT', () => { void shutdown() })
  process.on('SIGTERM', () => { void shutdown() })
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** standalone CLI 判定（Windows/POSIX 路径分隔符通吃；直接执行才启动）。 */
{
  const self = process.argv[1] ?? ''
  const sameFile = (() => {
    try { return pathToFileURL(resolve(self)).href === import.meta.url } catch { return false }
  })()
  const byLayout = basename(self) === 'index.js' && basename(dirname(self)) === 'gateway'
  if (self !== '' && (sameFile || byLayout)) {
    main().catch((e: unknown) => {
      process.stderr.write(`[agentos] gateway failed to start: ${errText(e)}\n`)
      process.exit(1)
    })
  }
}
