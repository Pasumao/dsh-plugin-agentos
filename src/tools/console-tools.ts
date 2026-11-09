/**
 * tools/console-tools.ts — console＿＊ 两工具原始定义与执行桥（设计书 §8.1/§8.2 → 模型工具面）。
 *
 * 条款 ↔ 实现对照：
 *   §8.1 三模式   console_run(command, mode?)：sync 内联等完成；async 即返
 *                 {jobId, accepted} 受理回执；async-notify 同 async + 完成时
 *                 经 deps.onNotify → 壳层 steer 回投（§8.3 中断投递——内核不碰 dsh）
 *   §8.2 增量读   console_status(jobId, since?)：{newOutput, nextOffset, done}，
 *                 工具文案引导「done=false 时带 since=nextOffset 续读，勿空转轮询」
 *  （超时/优雅杀/池忙 CONSOLE_POOL_BUSY 等在 ConsoleHost 内核，此处只透传形状。）
 *
 * 结果纪律：结构化返回、绝不 throw；sessionId 从 exec 上下文
 * 解析（job 归属会话 = 级联 kill/归档互锁的单位），无会话报 CONSOLE_NO_SESSION。
 * 取消契约（P2-A，2026-11-08）：exec.signal（宿主恒给，rc.5 实装核对）原样转发
 * 进 ConsoleHost.run spec——回合中止时 sync 在途命令被两段杀收 killed，工具
 * Promise 即刻落定（KB tools.md：「Async work must observe or forward exec.signal」）。
 *
 * 零依赖：不 import 内核实现（ConsoleHost 由壳层注入）。
 */
import type { RawToolDef, ToolExecFace } from './types.js';
import type { PendingToolDef } from './output.js';
import { sessionIdOf } from './types.js';
import { withToolOutputs } from './output.js';

/** 壳层注入的 ConsoleHost 结构化最小面（与 src/console/host.ts 实现对齐）。 */
export interface ConsoleHostToolFace {
  run(
    spec: {
      sessionId: string;
      consoleName?: string;
      command: string;
      mode?: 'sync' | 'async' | 'async-notify';
      timeoutMs?: number;
      tailLines?: number;
      /** 回合级取消信号（P2-A）：宿主 exec.signal 透传；中止 → 两段杀收 killed。 */
      signal?: AbortSignal;
    },
    onComplete?: (payload: unknown) => void,
  ): Promise<unknown> | unknown;
  status(jobId: string, since?: number): unknown;
}

/** 工具工厂依赖。 */
export interface ConsoleToolsDeps {
  /** ConsoleHost 缺席 = console 托管未启用（池未建/宿主降级）。 */
  consoleHost: ConsoleHostToolFace | null;
  /** async-notify 完成回调出口（壳层接 steer 回投 + 降级落盘提示）。 */
  onNotify?(payload: unknown): void;
  /**
   * v0.12.0 子模块开关读面（壳层 modules 开关板）：缺省/true = 启用；false =
   * console 子模块被面板关闭——工具以 CONSOLE_MODULE_DISABLED 结构化拒绝（不炸、
   * 不误报成功），面板重新开启后即恢复，无需重启。
   */
  isEnabled?: () => boolean;
}

/**
 * 宿主产出/抛出物 → 结构化工具结果。
 *
 * v0.21.1 修复：旧判据 `'error' in value` 对真实抛出物全漏——ConsolePoolBusyError
 * 的错误体在 `.body`（host.ts 结构化契约）、普通 Error（查无 job / 参数错等）无
 * 自有可枚举属性，双双落 ok:true 分支（模型看到「受理成功」却无 jobId / 裸空
 * 对象），违背 tools/types.ts「绝不 throw、错误以 {ok:false,error:{…}} 返回」
 * 契约。现按形状分类（零依赖：鸭子类型，不 import host 实现）：
 *   ① Error 实例且 .body 带 {error:{…}}（ConsolePoolBusyError）→ 按 body 结构化；
 *   ② 其余 Error 实例 → CONSOLE_ERROR + message；
 *   ③ 非 Error 对象但带 error 键：宿主返回（不抛）的结构化错误形态（防御保留）；
 *   ④ 其余 → 成功载荷（ok + 原样展开）。
 */
function toResult(value: unknown): unknown {
  if (value instanceof Error) {
    const body = (value as { body?: unknown }).body
    if (body !== null && typeof body === 'object' && 'error' in (body as Record<string, unknown>)) {
      const err = (body as { error: { code?: string; message?: string } }).error
      return { ok: false, error: { code: err.code ?? 'CONSOLE_ERROR', message: err.message ?? value.message } }
    }
    return { ok: false, error: { code: 'CONSOLE_ERROR', message: value.message !== '' ? value.message : 'console error' } }
  }
  if (value !== null && typeof value === 'object' && 'error' in (value as Record<string, unknown>)) {
    const err = (value as { error: { code?: string; message?: string } }).error;
    return { ok: false, error: { code: err.code ?? 'CONSOLE_ERROR', message: err.message ?? 'console error' } };
  }
  return { ok: true, ...(value as Record<string, unknown> | null) };
}

/** console_run / console_status 两工具（§8.1/§8.2）。 */
export function createConsoleTools(deps: ConsoleToolsDeps): RawToolDef[] {
  const disabled = { ok: false, error: { code: 'CONSOLE_DISABLED', message: 'console 托管未启用（宿主降级或未配置）' } };
  const moduleDisabled = { ok: false, error: { code: 'CONSOLE_MODULE_DISABLED', message: 'console 子模块已被关闭（AgentOS 面板可重新开启）' } };
  const gated = (): boolean => deps.isEnabled !== undefined && deps.isEnabled() === false;
  const sidOf = (exec: ToolExecFace): string | null => sessionIdOf(exec);

  const run: PendingToolDef = {
    name: 'console_run',
    description:
      '在持久控制台执行命令。mode=sync（默认）短命令内联返回；mode=async 立即返回 jobId 后台执行；' +
      'mode=async-notify 完成时自动把结果回投本会话（无需轮询）。长命令（预期 >10s）必须用 async-notify，' +
      '勿用 sync 空转阻塞。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '待执行命令行' },
        mode: { type: 'string', description: "sync | async | async-notify，默认 sync" },
        consoleName: { type: 'string', description: '控制台名（同会话同名共享持久壳，cwd/环境跨命令保持），默认 default' },
        timeoutMs: { type: 'number', description: '超时 ms（超时先优雅终止再强杀）' },
        tailLines: { type: 'number', description: '返回尾部行数，默认 40' },
      },
      required: ['command'],
    },
    execute: (args, exec) => {
      if (deps.consoleHost === null) return disabled;
      if (gated()) return moduleDisabled;
      const sid = sidOf(exec);
      if (sid === null) {
        return { ok: false, error: { code: 'CONSOLE_NO_SESSION', message: 'console_run 须在会话内调用（job 归属会话，会话销毁级联终止）' } };
      }
      try {
        const mode = args.mode === 'async' || args.mode === 'async-notify' ? args.mode : 'sync';
        // exactOptionalPropertyTypes：可选字段只在有值时落键，不显式传 undefined。
        const spec: Parameters<ConsoleHostToolFace['run']>[0] = {
          sessionId: sid,
          command: String(args.command),
          mode,
        };
        if (typeof args.consoleName === 'string' && args.consoleName !== '') spec.consoleName = args.consoleName;
        if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) spec.timeoutMs = args.timeoutMs;
        if (typeof args.tailLines === 'number' && Number.isFinite(args.tailLines)) spec.tailLines = args.tailLines;
        // P2-A 取消契约（KB tools.md「Async work must observe or forward exec.signal」；
        // rc.5 实装 exec 恒带 signal）：透传给 ConsoleHost.run——回合中止 → 在途命令
        // 两段杀收 killed，sync 的工具 Promise 即刻落定，回合收尾不被拖到命令自然完成。
        if (exec.signal !== undefined) spec.signal = exec.signal;
        const payload = deps.consoleHost.run(
          spec,
          mode === 'async-notify' ? (p) => deps.onNotify?.(p) : undefined,
        );
        if (payload instanceof Promise) {
          return payload.then(toResult, toResult);
        }
        return toResult(payload);
      } catch (e: unknown) {
        return toResult(e);
      }
    },
  };

  const status: PendingToolDef = {
    name: 'console_status',
    description:
      '查询托管 job 状态与增量输出。首查不带 since；done=false 时带 since=nextOffset 续读。' +
      'async-notify 模式无需轮询（完成自动回投），本工具用于 async 模式或补看日志。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        since: { type: 'number', description: '上次返回的 nextOffset（字节偏移），增量读取' },
      },
      required: ['jobId'],
    },
    execute: (args) => {
      if (deps.consoleHost === null) return disabled;
      if (gated()) return moduleDisabled;
      const jobId = String(args.jobId);
      try {
        return toResult(
          typeof args.since === 'number' && Number.isFinite(args.since)
            ? deps.consoleHost.status(jobId, args.since)
            : deps.consoleHost.status(jobId),
        );
      } catch (e: unknown) {
        return toResult(e);
      }
    },
  };

  return withToolOutputs([run, status]);
}
