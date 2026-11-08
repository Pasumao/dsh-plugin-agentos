/**
 * console/types.ts — P4 异步控制台托管内核契约面（设计书 §8，模块 C8 配套）。
 *
 * 本文件是**架构师冻结契约**：host/text/ledger 三模块按此实现（2026-10-13 勘误
 * 横幅：P4 批次 2026-10-11 丢失，自 v0.7.0 起按本契约重建）。
 *
 * 条款 ↔ 契约对照（DESIGN §8）：
 *   §8.1 三模式          ConsoleMode / ConsoleRunResult（async 即返 jobId；
 *                        async-notify 完成回调 onComplete——steer 回投在壳层，
 *                        内核零 dsh 依赖）
 *   §8.2 持久壳池        每（会话×控制台名）常驻 shell，闲置回收；cwd/环境跨命令保持
 *   §8.2 输出捕获        全量落盘 jobs/<id>.log（每 job 独立 append 文件；保留期
 *                        由 F11 结果 GC 与 scratch TTL 管——不是同文件轮转）；工具
 *                        返回只带尾部 N 行 + 路径；
 *                        status(jobId, since) 增量读取
 *   §8.2 编码/退出码     Windows UTF-8 输出管道；超时先优雅（§8.2 两段，见下）再 kill；
 *                        PS 命令 Base64(ASCII) 经 Invoke-Expression 提交（CP936 免疫）；
 *                        退出码哨兵读壳自身变量
 *   §8.2 生命周期        结果保留期 23h（F11：严格短于 scratch TTL 24h——同为 24h 会
 *                        「通知说结果还在、去读已被 GC」竞态）；会话销毁 → 级联 kill
 *   §8.2 F9 孤儿收割     ledger.ts shells.json PID 台账 + bootId 陈旧判定；
 *                        reclaimOrphans() 跨 boot 一律收割
 *   §8.2 F12 归档互锁    sessionActivityProbe()（在途 job 阻止归档）+
 *                        beginArchiveDrain()（最大阻塞窗超窗强杀 + 结果保留 +
 *                        downgraded 降级不回投）
 *   §8.2 独立资源池      maxJobs 默认 6 + 排队 + CONSOLE_POOL_BUSY（镜像网关错误
 *                        JSON 族，**不进** ERROR_CONTRACT——console 是本地资源，
 *                        不占 LLM 信号量，单独设池 §8.2 资源池化）
 *   §9.4 咬合            jobsDirOf seam：console 日志落 mem 区 scratch（壳层桥接，
 *                        两内核互不 import）；jobsDirOf 为空时回退自管目录
 *
 * 零依赖纪律：仅 node: 内置类型；不 import 任何包、不 import 内核其他模块
 *（events/budget 等桥接由壳层 src/index.ts 完成）。
 */

/** §8.1 三种执行模式。 */
export type ConsoleMode = 'sync' | 'async' | 'async-notify';

/** job 终态（FAILED/KILLED 区分：FAILED=命令自身失败，KILLED=超时/归档/收割击杀）。 */
export type JobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'killed'
  | 'downgraded';

/** §8.1 run() 入参。consoleName 缺省 'default'（每会话×控制台名一个常驻壳）。 */
export interface JobSpec {
  /** 发起会话 id（持久壳池键 × 级联 kill × 归档互锁的归属单位）。 */
  sessionId: string;
  /** 控制台名（持久壳池键第二维）。 */
  consoleName?: string;
  /** 待执行命令行（PowerShell 在 Windows、bash 否则——由壳层平台判定）。 */
  command: string;
  /** 执行模式，缺省 'sync'。 */
  mode?: ConsoleMode;
  /** 超时 ms（两段：前段优雅杀/POSIX SIGTERM，宽限期后 kill -9。Windows 优雅段
   *  实况 = taskkill /pid 不带 /F——对无头 pwsh 实为 no-op，宽限期后恒靠强杀收场）。 */
  timeoutMs?: number;
  /** 回合级取消信号（P2-A，2026-11-08）：中止 → 两段杀收 killed（终态语义同超时
   *  路径）；提交时已 aborted → 不执行直接 killed；排队中中止 → 出队收 killed。
   *  缺省 = 无回合级取消（行为与 v0.20.7 逐位一致）。 */
  signal?: AbortSignal;
  /** 工具返回的尾部行数（缺省 40）。 */
  tailLines?: number;
  /** async-notify 模式的完成回调载荷由内核组装，本字段仅供壳层透传关联回 id。 */
  correlateId?: string;
}

/** 单条 job 记录（status() / 台账 / 归档互锁共同消费）。 */
export interface JobRecord {
  id: string;
  sessionId: string;
  consoleName: string;
  command: string;
  mode: ConsoleMode;
  status: JobStatus;
  /** 创建时刻（注入时钟口径）。 */
  t0: number;
  startedAt?: number;
  finishedAt?: number;
  /** 退出码（killed 时为 null——被信号击杀无退出码语义）。 */
  exitCode?: number | null;
  /** 全量日志落盘路径（jobs/<id>.log）。 */
  logPath: string;
  /** downgraded 原因（F12：归档超窗强杀 / steer 无处投递）。 */
  downgraded?: 'archive-timeout' | 'session-gone';
}

/** §8.1 run() 的 sync 结果 / console_status 的完整视图。 */
export interface ConsoleRunResult {
  jobId: string;
  status: JobStatus;
  exitCode?: number | null;
  /** 尾部输出（≤ tailLines 行）。 */
  output: string;
  /** true = 输出被截断，全量在 logPath。 */
  truncated: boolean;
  logPath: string;
  /** async/async-notify 模式：job 已受理后台执行，本结果只是受理回执。 */
  accepted?: boolean;
  /** F11 提示：结果将于何时被回收（ms 时钟口径），需保留走 mem_persist。 */
  expiresAt?: number;
}

/** §8.2 console_status(jobId, since) 增量读取结果。 */
export interface ConsoleStatusResult {
  job: JobRecord;
  /** 自 since 字节偏移（上一次返回的 nextOffset）起的新增输出（文本已解码）。 */
  newOutput: string;
  /** 下一次增量读取的字节偏移（全量日志口径）。 */
  nextOffset: number;
  /** 是否已终态（终态后轮询停止）。 */
  done: boolean;
}

/** §8.2 F12 归档互锁：workspace/session-activity waterfall 上报的在途项。 */
export interface ArchiveProbeItem {
  /** AG-21：对齐 dsh-workspace SessionActivityItem 契约 {id, label?}——jobId 改名 id。 */
  id: string;
  /** 人读条目（console 名 + 命令 + 已运行时长；归档拒绝详情渲染用）。 */
  label: string;
}

/** §8.2 async-notify 完成回调载荷（壳层据此组装 steer 文本）。 */
export interface ConsoleNotifyPayload {
  job: JobRecord;
  /** 尾部输出（≤ tailLines）。 */
  output: string;
  truncated: boolean;
  expiresAt: number;
}

/**
 * ConsoleHost 构造选项（全部可注入——单测零真实进程/零真实时钟也可跑，
 * 但默认值走真实 child_process 与 Date.now）。
 */
export interface ConsoleHostOptions {
  /** §9.4 seam：返回该会话 mem scratch jobs 目录；缺省回退 `<root>/fallback/jobs`。 */
  jobsDirOf?: (sessionId: string) => string | null;
  /** 日志回退根目录（jobsDirOf 未提供/返回 null 时用）。 */
  fallbackRoot?: string;
  /** §8.2 资源池并发（缺省 6）。 */
  maxJobs?: number;
  /** §8.2 排队上限（超过即 CONSOLE_POOL_BUSY；缺省 64）。 */
  maxQueue?: number;
  /** 持久壳闲置回收 ms（缺省 300_000）。 */
  idleShellTtlMs?: number;
  /** F11 结果保留期小时（缺省 23——严格 < scratch TTL 24h）。 */
  resultRetentionH?: number;
  /** F12 归档互锁最大阻塞窗 ms（缺省 600_000 = 10min）。 */
  archiveBlockMaxMs?: number;
  /** 优雅宽限期 ms（发优雅杀/SIGTERM 后等这么久才 kill -9；缺省 3000）。 */
  graceMs?: number;
  /** 注入时钟（缺省 Date.now）。 */
  now?: () => number;
  /** 注入随机（jobId 组分；缺省 Math.random）。 */
  random?: () => number;
  /**
   * 进程工厂 seam（缺省 node:child_process.spawn）。参数 (cmd, args, opts)；
   * 返回最小进程面（stdout/stderr 可读、stdin 可写、kill、exit 事件、pid）。
   * 单测以 fake 进程注入实现两段超时/收割/级联确定性验证；真机默认 spawn。
   */
  spawn?: ConsoleSpawn;
  /** 平台判定 seam（缺省 process.platform === 'win32'）。 */
  isWindows?: boolean;
  /** C8 台账注入（加法式扩展 2026-10-14，形状见 ConsoleLedgerLike；缺省 = 无台账裸跑）。 */
  ledger?: ConsoleLedgerLike;
}

/** 进程最小面（child_process.ChildProcess 的结构化子集，可 fake）。 */
export interface ConsoleProcess {
  pid?: number;
  stdout: { on(event: 'data', cb: (chunk: Buffer) => void): void };
  stderr: { on(event: 'data', cb: (chunk: Buffer) => void): void };
  stdin: { write(chunk: string): void; end(): void };
  /** 优雅杀（Windows = taskkill /pid 不带 /F 或注入实现；对无头 pwsh 实为 no-op，
   *  实际收场靠 graceMs 后的强杀——诚实口径，勿再写成「Ctrl+C 等价」）。 */
  killGraceful(): void;
  /** 强杀（kill -9 / taskkill /F）。 */
  killForce(): void;
  on(event: 'exit', cb: (code: number | null) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
}

/** 进程工厂签名（spawn(command, args, opts)）。 */
export type ConsoleSpawn = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string> },
) => ConsoleProcess;

/** async-notify 完成回调（§8.1 中断投递的内核侧出口）。 */
export type OnJobComplete = (payload: ConsoleNotifyPayload) => void;

/** CONSOLE_POOL_BUSY 错误体（镜像网关错误 JSON 族 {error:{code,message,...}}，
 *  不进 ERROR_CONTRACT——见文件头 §8.2 资源池化）。 */
export interface ConsoleErrorBody {
  error: {
    code: 'CONSOLE_POOL_BUSY';
    message: string;
    busy: number;
    queued: number;
    maxJobs: number;
  };
}

// ---------- 加法式扩展（2026-10-14 P4 重建批次；仅补接口，既有条款零改动） ----------

/** C8 台账最小面（§8.2 F9 孤儿收割配套）。
 *
 *  加法原因：F9 条款要求「构造时接收 ledger」，但冻结契约原文漏列该注入字段。
 *  host 只依赖此结构形状（不直接 import ledger 模块，内核内单向依赖保持
 *  host → types only）；console/ledger.ts 的 ShellLedger 结构兼容本面。
 */
export interface ConsoleLedgerLike {
  /** 常驻壳 spawn 成功即登记（pid 台账 + 当前 bootId 戳）。 */
  register(entry: { pid: number; sessionId: string; consoleName: string; startedAt: number }): void;
  /** 壳退出/被杀/回收时注销。 */
  unregister(pid: number): void;
  /** 跨 boot 孤儿收割（boot() 时调用；返回值形状由实现自定，host 不消费）。 */
  reclaimOrphans(): unknown;
  /** dispose 排水：台账清空（杀全部壳后调用）。 */
  clear(): void;
}
