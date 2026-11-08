/**
 * tools/lifecycle.ts — steer 回投 + 归档互锁/GC 接线件（设计书 §8.2 F12/§8.3/§9.3-3 壳后半）。
 *
 * 条款 ↔ 实现对照：
 *   §8.3 中断投递   steerCompletion(payload, agents)：完成事件 → 组装
 *                   jobId+退出码+尾部输出 消息 → agents.get(sessionId).steer(...)
 *                  （idle 开新轮 / running 下一步骤边界消费）；会话已归档时
 *                   get() 返回 undefined → 降级 {delivered:false, reason:'session-gone'}
 *                  （结果已落盘 logPath + F11 保留期内可 mem_persist——文案写明）。
 *                   source 用 v4 'plugin:dsh-plugin-agentos' 形状（agents-gen 实测）。
 *   §8.2 F12 互锁   onSessionActivity(sessionId)：workspace/session-activity
 *                   waterfall 上报——在途 job 非空即请求归档方等待（最大阻塞窗
 *                   由 ConsoleHost.archiveBlockMaxMs 承担，超窗 beginArchiveDrain
 *                   强杀 + 降级）；onSessionStop(sessionId)：archiveSession 落定后
 *                   派发（parallel）——console 强杀收尾 + mem gcSession 整空间清扫
 *                  （§9.3-3「归档即释放」的实现点）+ shared 引用清账由池内 gc 完成。
 *
 * 零依赖：不 import 内核实现；结构化注入面，tests/p5b 以 stub 锁定调用序。
 */
import type { AgentsRegistryFace } from './types.js';
import { buildSteerMessage } from './types.js';

/** ConsoleHost 完成回调载荷（src/console/types.ts ConsoleNotifyPayload 的结构化面）。 */
export interface SteerPayload {
  job: {
    id: string;
    sessionId: string;
    consoleName: string;
    command: string;
    status: string;
    exitCode?: number | null;
    logPath: string;
    downgraded?: string;
  };
  output: string;
  truncated: boolean;
  expiresAt: number;
}

/** steer 回投结果。 */
export interface SteerOutcome {
  delivered: boolean;
  reason?: 'session-gone';
}

/** 退出码 → 人读短语（模型友好；killed 无退出码语义）。 */
function exitPhrase(status: string, exitCode: number | null | undefined): string {
  if (status === 'completed') return `退出码 ${exitCode ?? 0}（成功）`;
  if (status === 'failed') return `退出码 ${exitCode ?? '?'}（命令失败）`;
  if (status === 'killed') return '被终止（超时或会话归档）';
  if (status === 'downgraded') return '会话归档，结果仅落盘保留（不回投）';
  return `状态 ${status}`;
}

/**
 * §8.3 中断投递：console job 完成 → steer 回投发起会话。
 * 降级路径（归档竞态）：agents.get() 已 undefined → delivered:false——调用方
 * （壳层）无需补偿：结果在 logPath、F11 保留期自 GC，消息文案已含提示。
 */
export function steerCompletion(payload: SteerPayload, agents: AgentsRegistryFace): SteerOutcome {
  const text = [
    `[agentos] 控制台任务完成：${payload.job.id}（${payload.job.consoleName}）`,
    `命令：${payload.job.command}`,
    `${exitPhrase(payload.job.status, payload.job.exitCode)}`,
    `输出${payload.truncated ? '（截断，全量见日志）' : ''}：`,
    payload.output,
    `日志：${payload.job.logPath}`,
    `结果保留至 ${new Date(payload.expiresAt).toISOString()}，需长期保存请 mem_persist 或自行落盘。`,
  ].join('\n');
  const handle = agents.get(payload.job.sessionId);
  if (handle === undefined) {
    return { delivered: false, reason: 'session-gone' };
  }
  handle.steer(buildSteerMessage(text));
  return { delivered: true };
}

/** 壳层注入的互锁依赖面。 */
export interface ArchiveWiringDeps {
  consoleHost: {
    /** F12 在途 job 清单（§8.2 sessionActivityProbe；AG-21 起为契约形状 {id, label}）。 */
    sessionActivityProbe(sessionId: string): Array<{ id: string; label: string }>;
    /** F12 归档收尾：超窗强杀 + 结果保留 + downgraded 降级不回投。 */
    beginArchiveDrain(sessionId: string): unknown;
    /** 兜底级联杀壳（§8.2 生命周期：会话销毁 → 托管 shell 级联 kill）。 */
    killSession(sessionId: string): unknown;
  } | null;
  /** mem 整空间清扫（壳层映射到该会话所属池的 gcSession；§9.3-3）。 */
  memGcSession(sessionId: string): void;
}

/** 归档互锁/GC 接线件（壳层挂 workspace/session-activity 与 workspace/session-stop）。 */
export function createArchiveWiring(deps: ArchiveWiringDeps): {
  /** session-activity waterfall 消费：blocked=true 表示有在途 job，请求归档方等待。 */
  onSessionActivity(sessionId: string): { blocked: boolean; jobs: Array<{ id: string; label: string }> };
  /** session-stop parallel 消费：console 收尾 + mem 整空间清扫（可 await 持久化屏障）。 */
  onSessionStop(sessionId: string): void;
} {
  return {
    onSessionActivity(sessionId: string) {
      if (deps.consoleHost === null) return { blocked: false, jobs: [] };
      const jobs = deps.consoleHost.sessionActivityProbe(sessionId);
      return { blocked: jobs.length > 0, jobs };
    },
    onSessionStop(sessionId: string) {
      if (deps.consoleHost !== null) {
        deps.consoleHost.beginArchiveDrain(sessionId);
        deps.consoleHost.killSession(sessionId);
      }
      deps.memGcSession(sessionId);
    },
  };
}
