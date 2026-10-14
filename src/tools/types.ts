/**
 * tools/types.ts — mem＿＊/console＿＊ 工具面 + steer 回投 + 归档互锁/GC 接线件的
 * 结构化契约（设计书 §8.3/§9.2/§9.3-3/§9.4 壳后半）。
 *
 * 零依赖惯例（KB §2.1 + WORKSPACE\plugins\README.md）：工具用**原始 JSON Schema
 * definition** 形状注册（ctx.tools.register 原生通道）——自动享受权限闸门
 *（tools/pre-execute，windows-guard 同闸）、context-trim 门控、工具展示层；
 * 不 import ＠deepseek-ai/*。
 *
 * 工具执行结果纪律：**返回结构化结果、绝不 throw 给宿主**——错误以
 * `{ ok: false, error: { code, message, ... } }` 返回（镜像网关错误 JSON 族），
 * 模型可读可行动（分批/改参数），工具轮次不炸。
 *
 * 本文件只定结构化注入面；实现分 tools/mem-tools.ts / tools/console-tools.ts /
 * tools/lifecycle.ts 三件（架构师批次交付，tests/p5b 以 stub 注入锁定）。
 */

/** 注册侧原始工具定义（dsh ToolDefinition 的结构化最小面）。 */
export interface RawToolDef {
  name: string;
  description: string;
  parameters: unknown;
  execute: (args: Record<string, unknown>, exec: ToolExecFace) => Promise<unknown> | unknown;
}

/** 工具执行上下文（dsh exec 的结构化最小面）。 */
export interface ToolExecFace {
  agent?: {
    session?: {
      id?: string;
      header?: { cwd?: string };
    };
  };
}

/** 注册器面（ctx.tools.register 原始形状）。 */
export interface ToolsRegistryFace {
  register(def: RawToolDef): unknown;
}

/** agent 句柄面（steer 回投用；ctx.agents.get(id) 的结构化最小面）。 */
export interface AgentsRegistryFace {
  get(id: string): { steer(message: unknown): unknown } | undefined;
}

/**
 * UserMessage 构造（v4 source 形状：'plugin:<包名>'——agents-gen 实测定版，
 * 退役的 { kind: 'plugin', plugin } 包装在消息准入处被拒）。
 */
export function buildSteerMessage(text: string): {
  content: Array<{ type: 'text'; text: string }>;
  source: { kind: 'plugin:dsh-plugin-agentos' };
} {
  return {
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-plugin-agentos' },
  };
}

/** 工具执行期间解析会话 id；无会话上下文返回 null（工具据此报 MEM_NO_SESSION）。 */
export function sessionIdOf(exec: ToolExecFace): string | null {
  const id = exec.agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** 工具执行期间解析会话 cwd（本地惯例：exec.agent.session.header.cwd，兜底 process.cwd()）。 */
export function cwdOf(exec: ToolExecFace): string {
  const cwd = exec.agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
}
