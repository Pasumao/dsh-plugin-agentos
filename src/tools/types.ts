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
import { randomUUID } from 'node:crypto';

/**
 * 宿主 output 投影面（0.2.1-rc.3 dsh-tools register 强制契约，app.asar 实证
 * `tool "X" must declare output { schema, render, presentationMeta? }`）。
 *
 * - schema：**raw JSON-Schema 子集**（关键词白名单 type/oneOf/properties/required/
 *   additionalProperties/items/enum/const + 注释键；`required` 只允许 type:"object"
 *   节点上的字符串数组、且须指向已声明属性）。注意与官方 defineTool 作者 DSL 不同：
 *   属性内 `required: true` 布尔走编译层，raw register 不认——一律用对象层数组。
 * - render(args, value)：value = execute 返回值经无损 JSON 快照 + schema 校验后的
 *   冻结副本；返回内容块数组（官方形状 `[{ type: 'text', text }]`，须无损 JSON）。
 * - presentationMeta(args, value)：可选，客户端结构化展示元数据（无损 JSON）。
 */
export interface ToolOutputFace {
  schema: unknown;
  render: (args: Record<string, unknown>, value: unknown) => unknown;
  presentationMeta?: (args: Record<string, unknown>, value: unknown) => unknown;
}

/** 注册侧原始工具定义（dsh ToolDefinition 的结构化最小面）。 */
export interface RawToolDef {
  name: string;
  description: string;
  parameters: unknown;
  /** 宿主强制（v0.17.0 起）：缺省 = rc.3 register 直接 TypeError（十件工具曾因此全静默未挂）。 */
  output: ToolOutputFace;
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
  /**
   * 回合级取消信号（P2-A，2026-11-08）：宿主 execute 收到的 exec 恒带
   * `signal: AbortSignal`（0.2.1-rc.5 实装核对：@deepseek-ai/dsh-tools
   * lib/types/index.d.ts `ToolExecutionInput.signal`——「Required caller-owned
   * cancellation for this invocation」，经 ToolExecution/ToolRunContext 透传到
   * execute 的 exec；KB tools.md「Async work must observe or forward exec.signal」
   * 与实装一致）。本结构化最小面声明为可选：测试/旧宿主桩可缺省，桥接侧按
   * undefined 防御。异步工具必须观察或转发本信号，使回合中止时在途工作可达
   * 静默（console_run 桥进 ConsoleHost.run → 两段杀收 killed）。
   */
  signal?: AbortSignal;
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
 *
 * **必须携带完整消息标识**（id + role + content + source，dsh-llm createUserMessage
 * 同形）：v4 会话校验要求落盘的 user/message 事件带 `data.id`（字符串）+ `role:'user'`，
 * 否则宿主把 steer 消息原样落盘成无标识消息，会话重读即判 corrupt
 * （"session event at seq N lacks an identified message"，2026-11-07 实锤——
 * 此前只投 content+source，八个会话历史被写坏）。
 */
export function buildSteerMessage(text: string): {
  id: string;
  role: 'user';
  content: Array<{ type: 'text'; text: string }>;
  source: { kind: 'plugin:dsh-plugin-agentos' };
} {
  return {
    id: randomUUID(),
    role: 'user',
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
