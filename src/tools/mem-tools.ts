/**
 * tools/mem-tools.ts — mem＿＊ 八工具原始定义与执行桥（设计书 §9.2 内存 syscall → 模型工具面）。
 *
 * 条款 ↔ 实现对照（§9.2 工具接口表）：
 *   mem_alloc(name, bytes)   mmap/ENOMEM   → 超配额返回 MEM_OOM（附用量，§9.3-1）
 *   mem_read / mem_write     load/store    → 读写与元数据查询；read 支持 maxBytes 防 OOM
 *   mem_free(name)           munmap        → 引用计数 -1，到 0 真删
 *   mem_persist(name, dest)  msync         → 唯一持久化通道（dsh-fs 闸门在宿主侧工具执行器；
 *                                            内核池只做 destPath 基本检查）
 *   mem_share(name)          shm_open      → 升入 shared/ 返回 shareId（引用计数）
 *   mem_gc(sessionId?)       malloc_trim   → 手动回收 TTL/零引用页
 *   mem_stat                 top 内存区    → 本会话用量 / 全局水位 / 驱逐历史
 * 附加 release_share（mem_share 的配对动作，内核面有 releaseShare）。
 *
 * 结果纪律：返回 { ok, ... } / { ok: false, error: { code, message } }，绝不 throw
 *（镜像网关错误 JSON 族，模型可读可行动）。会话 id 从 exec 上下文解析（§kb：
 * exec.agent.session.id）——模型不传 sessionId，防越会话寻址；无会话上下文报
 * MEM_NO_SESSION（mem_stat/mem_gc 全局面除外）。
 *
 * 零依赖：不 import 内核实现（MemPool 由壳层注入）——工具面只认结构化
 * MemPoolToolFace，tests/p5b 以 stub 注入锁定。
 */
import type { RawToolDef, ToolExecFace } from './types.js';
import type { PendingToolDef } from './output.js';
import { sessionIdOf, cwdOf } from './types.js';
import { jsonSafeMemData, withToolOutputs } from './output.js';

/** 壳层注入的 MemPool 结构化最小面（与 src/mem/pool.ts 实现逐签名对齐）。 */
export interface MemPoolToolFace {
  alloc(sessionId: string, name: string, bytes: number): unknown;
  read(sessionId: string, name: string, opts?: { maxBytes?: number }): unknown;
  /** opts 对齐 MemWriteOpts（maxBytes 写入上限保护）；base64 解码归工具适配器。 */
  write(sessionId: string, name: string, data: string | Buffer, opts?: { maxBytes?: number }): unknown;
  free(sessionId: string, name: string): unknown;
  persist(sessionId: string, name: string, destPath: string): unknown;
  share(sessionId: string, name: string): unknown;
  /** 共享段 id 全局唯一，释放按段寻址（不带 sessionId——对齐 src/mem/pool.ts 实装）。 */
  releaseShare(shareId: string): unknown;
  gc(sessionId?: string): unknown;
  stat(): unknown;
}

/** 工具工厂依赖（壳层 buildSys 组装；pool 缺席 = mem 未启用）。 */
export interface MemToolsDeps {
  memPoolFor(cwd: string): MemPoolToolFace | null;
  /** 会话↔cwd 学习钩子（壳层维护 sessionId→cwd 表，供 console jobsDirOf 桥接）。 */
  onSessionSeen?(sessionId: string, cwd: string): void;
}

/** 统一成功/失败结果形状。 */
function okResult(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && 'error' in (value as Record<string, unknown>)) {
    const err = (value as { error: { code?: string; message?: string } }).error;
    return { ok: false, error: { code: err.code ?? 'MEM_ERROR', message: err.message ?? 'mem error' } };
  }
  return { ok: true, ...(value as Record<string, unknown> | null) };
}

/** 需会话上下文的执行包装。 */
function withSession(
  exec: ToolExecFace,
  run: (sessionId: string) => unknown,
): unknown {
  const sid = sessionIdOf(exec);
  if (sid === null) {
    return { ok: false, error: { code: 'MEM_NO_SESSION', message: 'mem 工具须在会话内调用（需要 sessionId 定位私有地址空间）' } };
  }
  return run(sid);
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** mem＿＊ 八工具 + release_share（§9.2 全 syscall 面）。 */
export function createMemTools(deps: MemToolsDeps): RawToolDef[] {
  const poolOf = (exec: ToolExecFace): MemPoolToolFace | null => deps.memPoolFor(cwdOf(exec));
  const noPool = { ok: false, error: { code: 'MEM_DISABLED', message: 'mem 池未启用（当前环境无可用工作区）' } };
  const def = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    run: (pool: MemPoolToolFace, args: Record<string, unknown>, exec: ToolExecFace) => unknown,
  ): PendingToolDef => ({
    name,
    description,
    parameters: { type: 'object', properties, required },
    execute: (args, exec) => {
      const pool = poolOf(exec);
      if (pool === null) return noPool;
      try {
        const sid = sessionIdOf(exec);
        if (sid !== null) deps.onSessionSeen?.(sid, cwdOf(exec));
        return run(pool, args, exec);
      } catch (e: unknown) {
        // 池内核以 throw 报 MemErrorBody 同形错误体时归一为结构化结果（绝不炸宿主）。
        const body = e as { error?: { code?: string; message?: string } };
        if (body !== null && typeof body === 'object' && body.error !== undefined) {
          return okResult({ error: body.error });
        }
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, error: { code: 'MEM_ERROR', message: msg } };
      }
    },
  });

  return withToolOutputs([
    def('mem_alloc', '在 .agent-mem 开一页具名内存（超配额拒绝，返回用量）。易失：会话归档即清空。',
      { name: { type: 'string', description: '页名（会话内唯一）' }, bytes: { type: 'number', description: '字节大小（正整数）' } },
      ['name', 'bytes'],
      (pool, args, exec) => withSession(exec, (sid) => {
        // P3：bytes 非法值此前静默归 0（分配 0 字节页成功）——非法入参结构化报错
        // （MEM_BAD_ARG），不再让「写坏入参」伪装成「分配成功」。
        if (!num(args.bytes) || !Number.isInteger(args.bytes) || args.bytes <= 0) {
          const got = args.bytes === undefined ? 'undefined' : JSON.stringify(args.bytes);
          return { ok: false, error: { code: 'MEM_BAD_ARG', message: `mem_alloc bytes 必须为正整数（收到 ${got}）` } };
        }
        return okResult(pool.alloc(sid, String(args.name), args.bytes));
      })),
    def('mem_read', '读取 .agent-mem 页内容与元数据（maxBytes 防超读）。data 为 UTF-8 文本；二进制页以 base64:true 返回（base64 解码后即原始字节）。',
      { name: { type: 'string' }, maxBytes: { type: 'number', description: '可选，最多读取的字节数' } },
      ['name'],
      (pool, args, exec) => withSession(exec, (sid) => okResult(jsonSafeMemData(num(args.maxBytes) ? pool.read(sid, String(args.name), { maxBytes: args.maxBytes }) : pool.read(sid, String(args.name)))))),
    def('mem_write', '写入 .agent-mem 页（text 或 base64）。',
      { name: { type: 'string' }, content: { type: 'string', description: '文本内容' }, base64: { type: 'boolean', description: 'true = content 为 base64' } },
      ['name', 'content'],
      (pool, args, exec) => withSession(exec, (sid) => {
        // base64 解码归工具适配器（池内核只收 string | Buffer）。
        const data = args.base64 === true ? Buffer.from(String(args.content), 'base64') : String(args.content);
        return okResult(pool.write(sid, String(args.name), data));
      })),
    def('mem_free', '释放 .agent-mem 页（引用计数 -1，到 0 真删）。',
      { name: { type: 'string' } }, ['name'],
      (pool, args, exec) => withSession(exec, (sid) => okResult(pool.free(sid, String(args.name))))),
    def('mem_persist', '唯一持久化通道：把页拷贝到工作区正式路径（易失 → 磁盘；destPath 走宿主 fs 闸门）。',
      { name: { type: 'string' }, destPath: { type: 'string', description: '工作区相对路径' } },
      ['name', 'destPath'],
      (pool, args, exec) => withSession(exec, (sid) => okResult(pool.persist(sid, String(args.name), str(args.destPath) ? args.destPath : '')))),
    def('mem_share', '把页升入共享内存段（跨会话），返回 shareId。',
      { name: { type: 'string' } }, ['name'],
      (pool, args, exec) => withSession(exec, (sid) => okResult(pool.share(sid, String(args.name))))),
    def('release_share', '释放共享内存段（引用计数 -1，到 0 回收）。',
      { shareId: { type: 'string' } }, ['shareId'],
      (pool, args) => okResult(pool.releaseShare(String(args.shareId)))),
    def('mem_gc', '手动回收 TTL 过期 scratch 与零引用页（sessionId 缺省 = 全池）。',
      { sessionId: { type: 'string', description: '可选，只清该会话' } },
      [],
      (pool, args) => okResult(str(args.sessionId) ? pool.gc(args.sessionId) : pool.gc())),
    def('mem_stat', '查看内存池用量：本会话/全局水位/驱逐历史（任务管理器同源数据）。',
      {}, [],
      (pool) => okResult(pool.stat())),
  ]);
}
