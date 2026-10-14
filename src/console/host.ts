/**
 * host.ts — ConsoleHost 异步控制台托管内核（设计书 §8，P4 批次，2026-10-14 重建）
 *
 * 设计条款 ↔ 本模块对照（DESIGN.md §8 / console/types.ts 头注 / 设计说明 P4 行）：
 *   §8.1 三模式        run(spec, onComplete?)：sync 内联等完成返回完整结果；
 *                      async 立即返回 {jobId, accepted:true} 受理回执；async-notify
 *                      同 async + 终态时 onComplete({job, output, truncated,
 *                      expiresAt}) 恰一次（steer 回投在壳层——内核零 dsh 依赖，
 *                      内核只在会话已亡/降级时抑制回调）。
 *   §8.2 持久壳池      每（sessionId × consoleName）一个常驻 pwsh/bash；cwd/环境
 *                      跨命令保持（同一壳内连续提交）；闲置 idleShellTtlMs 惰性
 *                      回收（run/status/probe/drain 入口顺手扫，零常驻定时器）；
 *                      会话销毁 → killSession 级联杀壳。
 *   §8.2 提交纪律      PS 命令经 Base64(ASCII) 编码后以 Invoke-Expression 提交
 *                      （CP936 控制台免疫；实测 PS5.1 stdin 读取器启动即按代码页
 *                      定型、运行期改 InputEncoding 无效）；壳初始化设
 *                      [Console]::OutputEncoding=UTF8；退出码用哨兵变量行
 *                      （PS: $LASTEXITCODE / bash: $?），host 扫描哨兵行取码。
 *   §8.2 输出捕获      全量落盘 jobs/<id>.log（jobsDirOf seam → null 回退
 *                      <fallbackRoot>/fallback/jobs；目录不存在则建）；行级增量
 *                      落盘；status(jobId, sinceOffset) 按字节偏移增量读取；
 *                      run 结果只带尾部 N 行 + logPath。
 *   §8.2 两段超时      超时先优雅（Windows taskkill /pid 不带 /F；POSIX SIGTERM）
 *                      等 graceMs 后强杀（taskkill /F /T；SIGKILL）；被杀 job
 *                      终态 killed、exitCode=null。击杀落点是被托管的壳本身
 *                      （命令经 Invoke-Expression 在壳内执行），壳亡即命令亡；
 *                      下条命令重新拉壳（持久态随壳丢失，实测可接受的取舍）。
 *   §8.2 独立资源池    maxJobs（缺省 6）并发 + maxQueue（缺省 64）排队；池满且
 *                      队满 → 抛 ConsolePoolBusyError（.body = ConsoleErrorBody，
 *                      镜像网关错误 JSON 族，不进 ERROR_CONTRACT）。
 *   §8.2 F11 保留期    resultRetentionH 缺省 23h——严格短于 scratch TTL 24h：
 *                      同为 24h 会有「通知说结果还在、去读已被 GC」的边界竞态
 *                      （通知发送与读取之间耗尽整窗）。过期结果惰性 GC（run/
 *                      status 等入口顺手扫，零常驻定时器）；日志盘面归 scratch
 *                      TTL（§9.4 咬合）管，内核只回收自己的 job 记录。
 *   §8.2 F12 归档互锁  sessionActivityProbe() 返回在途 job 清单（壳层挂
 *                      workspace/session-activity waterfall 阻止归档）；
 *                      beginArchiveDrain()：等至多 archiveBlockMaxMs，超窗在途
 *                      强杀 + 结果落盘保留 + 终态标 downgraded='archive-timeout'
 *                      + async-notify 不回投（会话已亡，steer 无处投递）。
 *   §8.2 F9/C8 台账    构造注入 ledger（ConsoleLedgerLike 结构面）；boot() 调
 *                      reclaimOrphans() 收割上个 boot 的孤儿壳；spawn 登记 /
 *                      退出注销 / dispose clear()。
 *   进程 seam          全部进程操作走 opts.spawn 注入（缺省 node:child_process
 *                      .spawn 真实包装）；单测以 fake 进程驱动确定性路径。
 *   状态映射约定       status 'killed' = 外力击杀（超时/会话级联/dispose）；
 *                      status 'downgraded' = F12 归档排水超窗强杀；downgraded
 *                      **字段**（status 保留 completed/failed）= 完成正常但回投
 *                      被抑制（会话已亡）——字段是「降级原因」，status 是「结局」。
 *
 * 定时器纪律：除 per-job 超时/宽限、归档排水等待与 init 握手守卫（全部临时、
 * 终态即清、不用 setInterval）外零常驻定时器；闲置回收与过期 GC 一律惰性。
 * 定时器保持 ref（不 unref）：终态即清不长期持进程，且避免测试/短命进程事件
 * 循环提前排空。
 *
 * 零运行时依赖：仅 node: 内置；text.ts 为本内核同批纯工具（无外部位）。
 */
import { spawn as realSpawn } from 'node:child_process';
import { openSync as fsOpenSync, closeSync as fsCloseSync, writeSync as fsWriteSync, readSync as fsReadSync, fstatSync as fsFstatSync, mkdirSync as fsMkdirSync } from 'node:fs';
import { join as pathJoin, dirname as pathDirname } from 'node:path';
import { tmpdir as osTmpdir } from 'node:os';
import type {
  ArchiveProbeItem,
  ConsoleErrorBody,
  ConsoleHostOptions,
  ConsoleLedgerLike,
  ConsoleNotifyPayload,
  ConsoleProcess,
  ConsoleRunResult,
  ConsoleSpawn,
  ConsoleStatusResult,
  JobRecord,
  JobSpec,
  JobStatus,
  OnJobComplete,
} from './types.js';
import { createUtf8Decoder, createLineSplitter, tailLines } from './text.js';

// ---------- 常量与提交协议 ----------

/** 退出码哨兵行（PS: ("__AGENTOS_EXIT_" + $LASTEXITCODE + "__")；bash: "__AGENTOS_EXIT_$?__"）。 */
const EXIT_SENTINEL_RE = /^__AGENTOS_EXIT_(-?\d+)__\s*$/;

/** PS 壳初始化：输出管道强制 UTF-8（§8.2 编码；stdin 侧代码页运行期改无效——Base64 提交免疫）。 */
const PS_INIT_COMMAND = '[Console]::OutputEncoding=[Text.Encoding]::UTF8';

/** PS 命令提交包装：Base64(UTF-8 字节) → ASCII 字面量，经 Invoke-Expression 还原执行（CP936 免疫）。
 *  闭合序列 ＞＞＞ 三层括号（FromBase64String / GetString / Invoke-Expression）＋引号 = ')))，
 *  缺一即 ParserError（真机 PS5.1 实证，2026-10-14 重建批次）。 */
const PS_B64_PREFIX = "Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('";
const PS_B64_SUFFIX = "')))";
/**
 * 退出码哨兵追加（PS 侧：读壳自身变量）。$LASTEXITCODE 只有 native 命令才设置
 * （纯 cmdlet 命令为 $null 且跨命令残留）——null 时回退 $? 两态（成功 0 / 失败 1）；
 * subexpression 在 Write-Output 前求值，$? 仍反映被 IEX 的命令。
 */
const PS_EXIT_SUFFIX = '; Write-Output ("__AGENTOS_EXIT_" + $(if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }) + "__")';
/** 退出码哨兵追加（bash 侧：读 $?）。多行命令的行协议边界风险见 submissionLine 注。 */
const BASH_EXIT_SUFFIX = '; echo "__AGENTOS_EXIT_$?__"';

/** 壳启动参数：-NoProfile 免配置污染、-NonInteractive 免提示符/PSReadLine、-Command - = stdin 读命令。 */
const PS_ARGS = ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '-'] as const;
const BASH_ARGS = ['--noprofile', '--norc'] as const;

const DEFAULT_MAX_JOBS = 6;
const DEFAULT_MAX_QUEUE = 64;
const DEFAULT_IDLE_SHELL_TTL_MS = 300_000;
const DEFAULT_RESULT_RETENTION_H = 23;
const DEFAULT_ARCHIVE_BLOCK_MAX_MS = 600_000;
const DEFAULT_GRACE_MS = 3000;
const DEFAULT_TAIL_LINES = 40;
/** init 握手守卫（真实时间；壳无响应/极慢的兜底，终态即清）。 */
const INIT_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * 组装单条提交行（§8.2 提交纪律）。Windows：Base64 包装 + $LASTEXITCODE 哨兵——
 * 原命令任意 Unicode/换行都在 Base64 内，行协议恒单行；POSIX：直拼 + $? 哨兵
 * （bash 原生 UTF-8；多行命令会破坏行协议——内核面向短命令场景，多行请走
 * 分号串接或脚本文件，PS 路无此限制）。
 */
export function submissionLine(command: string, isWindows: boolean): string {
  if (isWindows) {
    const b64 = Buffer.from(command, 'utf8').toString('base64');
    return PS_B64_PREFIX + b64 + PS_B64_SUFFIX + PS_EXIT_SUFFIX;
  }
  return command + BASH_EXIT_SUFFIX;
}

/** 握手行：壳就绪确认（PS 同行设 UTF-8 输出编码；bash 空真值命令）。响应哨兵即就绪。 */
function handshakeLine(isWindows: boolean): string {
  return isWindows ? PS_INIT_COMMAND + PS_EXIT_SUFFIX : 'true' + BASH_EXIT_SUFFIX;
}

// ---------- 错误体 ----------

/** CONSOLE_POOL_BUSY 错误（池满且队满；.body 镜像网关错误 JSON 族，壳层直接序列化）。 */
export class ConsolePoolBusyError extends Error {
  readonly body: ConsoleErrorBody;

  constructor(body: ConsoleErrorBody) {
    super(body.error.code + ': ' + body.error.message);
    this.name = 'ConsolePoolBusyError';
    this.body = body;
  }
}

// ---------- 内部结构 ----------

/** job 终态判定。 */
function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'killed' || status === 'downgraded';
}

/** 正整数参数兜底：非法回退缺省（镜像 budget.ts limitOrNull 风格）。 */
function positiveOr(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fallback;
  return Math.floor(v);
}

/**
 * job 的运行时内部态（record 为对外视图；其余为实现态，绝不外泄）。
 * finalized 幂等闸：自然完成 / 超时强杀 / 会话级联 / 排水超窗 / dispose 五路
 * 竞争同一 finalize，先到先得。
 */
interface JobInternal {
  record: JobRecord;
  timeoutMs: number | undefined;
  tailLinesN: number;
  onComplete: OnJobComplete | null;
  done: Promise<void>;
  doneResolve: () => void;
  cmdDone: Promise<void>;
  cmdDoneResolve: () => void;
  /** 哨兵扫描已武装（提交后开扫，防误吞壳横幅噪声）。 */
  armed: boolean;
  finalized: boolean;
  /** 两段超时相位（grace=已发优雅杀，force=已强杀）。 */
  killPhase: 'grace' | 'force' | null;
  /** 外力终态（killSession/dispose → killed；F12 排水超窗 → downgraded）。 */
  forceStatus: 'killed' | 'downgraded' | null;
  downgradeReason: 'archive-timeout' | 'session-gone' | null;
  sentinelExit: number | null;
  shellExitCode: number | null;
  writeFailed: boolean;
  timer1: ReturnType<typeof setTimeout> | null;
  timer2: ReturnType<typeof setTimeout> | null;
  logFd: number | null;
  outputText: string;
  logBytes: number;
  expiresAt: number;
  notified: boolean;
  /** 已离开全局队列进入运行（runningCount 口径）。 */
  started: boolean;
  /** 命令收尾时冲洗壳级半行缓冲的钩子（runCommandOn 挂、finalize 调一次）。 */
  flushHook: (() => void) | null;
}

/** 常驻壳内部态。 */
interface ShellInternal {
  key: string;
  sessionId: string;
  consoleName: string;
  proc: ConsoleProcess;
  pid: number | null;
  win: boolean;
  outDec: ReturnType<typeof createUtf8Decoder>;
  errDec: ReturnType<typeof createUtf8Decoder>;
  outSplit: ReturnType<typeof createLineSplitter>;
  errSplit: ReturnType<typeof createLineSplitter>;
  /** 当前命令的 job（null = 闲或 init 握手中）。 */
  currentJob: JobInternal | null;
  initResolve: ((ok: boolean) => void) | null;
  busy: boolean;
  /** 已领壳待跑的 job 数（防闲置回收误杀排队者）。 */
  waiters: number;
  lastUsed: number;
  dead: boolean;
  /** 壳级串行链（同壳命令先进先出）。 */
  chain: Promise<void>;
}

// ---------- 缺省进程工厂 ----------

/**
 * 真实进程包装（缺省 spawn）：child_process.ChildProcess → ConsoleProcess 最小面。
 * 两段杀（§8.2）：Windows 优雅 = taskkill /pid（不带 /F）、强杀 = taskkill /F /T
 * （连树）；POSIX 优雅 = SIGTERM、强杀 = SIGKILL。
 */
function defaultSpawn(command: string, args: readonly string[], opts: { cwd: string; env: Record<string, string> }): ConsoleProcess {
  const isWin = process.platform === 'win32';
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') mergedEnv[k] = v;
  }
  for (const [k, v] of Object.entries(opts.env)) {
    if (typeof v === 'string') mergedEnv[k] = v;
  }
  const child = realSpawn(command, [...args], { cwd: opts.cwd, env: mergedEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const graceful = (): void => {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      if (isWin) realSpawn('taskkill', ['/pid', String(pid)], { stdio: 'ignore' });
      else child.kill('SIGTERM');
    } catch {
      // 已亡：忽略
    }
  };
  const force = (): void => {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      if (isWin) realSpawn('taskkill', ['/F', '/T', '/pid', String(pid)], { stdio: 'ignore' });
      else child.kill('SIGKILL');
    } catch {
      // 已亡：忽略
    }
  };
  const wrapped = {
    stdout: child.stdout as unknown as ConsoleProcess['stdout'],
    stderr: child.stderr as unknown as ConsoleProcess['stderr'],
    stdin: child.stdin as unknown as ConsoleProcess['stdin'],
    killGraceful: graceful,
    killForce: force,
    on: (event: 'exit' | 'error', cb: (arg: number | null | Error) => void): void => {
      if (event === 'exit') child.on('exit', (code) => cb(code));
      else child.on('error', (err) => cb(err));
    },
  };
  const wrappedProc = wrapped as unknown as ConsoleProcess;
  if (child.pid !== undefined) wrappedProc.pid = child.pid;
  return wrappedProc;
}

// ---------- ConsoleHost ----------

/**
 * ConsoleHost — 异步控制台托管内核（§8.1 三模式 + §8.2 托管细节字面规格）。
 *
 * 调用方协议（架构师/壳层接线）：
 *   1. 构造（注入 ledger + jobsDirOf seam）→ boot()（收割上个 boot 孤儿壳）；
 *   2. console_* 工具 → run()（三模式；async-notify 的 onComplete 里做 steer 回投）；
 *   3. console_status 轮询 → status(jobId, sinceOffset)；
 *   4. workspace/session-activity → sessionActivityProbe()（在途即报，阻止归档）；
 *      归档必发 → await beginArchiveDrain()（互锁窗）；
 *   5. session/disposed → killSession()；插件 dispose → host.dispose()（杀全部壳 +
 *      ledger.clear()）。
 */
export class ConsoleHost {
  private readonly jobsDirOfFn: ((sessionId: string) => string | null) | null;
  private readonly fallbackRoot: string;
  private readonly maxJobs: number;
  private readonly maxQueue: number;
  private readonly idleShellTtlMs: number;
  private readonly retentionH: number;
  private readonly archiveBlockMaxMs: number;
  private readonly graceMs: number;
  private readonly nowFn: () => number;
  private readonly randFn: () => number;
  private readonly spawnFn: ConsoleSpawn;
  readonly isWindows: boolean;
  private readonly ledger: ConsoleLedgerLike | null;

  private readonly jobs = new Map<string, JobInternal>();
  private readonly shells = new Map<string, ShellInternal>();
  private readonly pendingShells = new Map<string, Promise<ShellInternal | null>>();
  private readonly queue: JobInternal[] = [];
  /** 已亡/排水中的会话（async-notify 完成一律降级不回投）。 */
  private readonly gone = new Set<string>();
  private runningCount = 0;
  private jobSeq = 0;
  private booted = false;
  private disposed = false;

  constructor(opts: ConsoleHostOptions = {}) {
    this.jobsDirOfFn = typeof opts.jobsDirOf === 'function' ? opts.jobsDirOf : null;
    this.fallbackRoot = typeof opts.fallbackRoot === 'string' && opts.fallbackRoot !== '' ? opts.fallbackRoot : pathJoin(osTmpdir(), 'agentos-console');
    this.maxJobs = positiveOr(opts.maxJobs, DEFAULT_MAX_JOBS);
    this.maxQueue = positiveOr(opts.maxQueue, DEFAULT_MAX_QUEUE);
    this.idleShellTtlMs = positiveOr(opts.idleShellTtlMs, DEFAULT_IDLE_SHELL_TTL_MS);
    this.retentionH = positiveOr(opts.resultRetentionH, DEFAULT_RESULT_RETENTION_H);
    this.archiveBlockMaxMs = positiveOr(opts.archiveBlockMaxMs, DEFAULT_ARCHIVE_BLOCK_MAX_MS);
    this.graceMs = positiveOr(opts.graceMs, DEFAULT_GRACE_MS);
    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    this.randFn = typeof opts.random === 'function' ? opts.random : Math.random;
    this.spawnFn = typeof opts.spawn === 'function' ? opts.spawn : defaultSpawn;
    this.isWindows = typeof opts.isWindows === 'boolean' ? opts.isWindows : process.platform === 'win32';
    this.ledger = opts.ledger ?? null;
  }

  // ---------- 生命周期 ----------

  /** 启动：C8 接线——收割上个 boot 的孤儿壳（幂等，仅首次生效）。 */
  boot(): void {
    if (this.booted) return;
    this.booted = true;
    this.ledger?.reclaimOrphans();
  }

  /** dispose 排水：杀全部壳 + 在途 job 收终态（不回投）+ 台账清空。幂等。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const sh of [...this.shells.values()]) this.destroyShell(sh);
    this.pendingShells.clear();
    for (const j of [...this.jobs.values()]) {
      if (isTerminal(j.record.status)) continue;
      j.forceStatus = 'killed';
      j.downgradeReason = null;
      this.finalize(j);
    }
    this.queue.length = 0;
    this.ledger?.clear();
  }

  // ---------- §8.1 三模式 ----------

  /**
   * 提交命令（§8.1）：
   *   sync          内联等待完成，返回完整结果（尾部 N 行 + exitCode + logPath）；
   *   async         立即返回受理回执 {jobId, accepted:true}，后台托管执行；
   *   async-notify  同 async；终态时 onComplete({job, output, truncated, expiresAt})
   *                 恰一次（降级/会话已亡/disposed 时抑制——steer 回投在壳层）。
   * 池满且队满 → 抛 ConsolePoolBusyError（.body = ConsoleErrorBody）。
   */
  async run(spec: JobSpec, onComplete?: OnJobComplete): Promise<ConsoleRunResult> {
    this.assertNotDisposed();
    if (spec === null || spec === undefined || typeof spec !== 'object') throw new TypeError('agentos console: spec required');
    if (typeof spec.sessionId !== 'string' || spec.sessionId === '') throw new TypeError('agentos console: sessionId required');
    if (typeof spec.command !== 'string' || spec.command === '') throw new TypeError('agentos console: command required');
    const mode: JobSpec['mode'] = spec.mode ?? 'sync';
    if (mode !== 'sync' && mode !== 'async' && mode !== 'async-notify') throw new TypeError('agentos console: mode invalid');
    this.gcExpired();
    this.sweepIdleShells();

    const consoleName = spec.consoleName ?? 'default';
    const id = this.newJobId();
    const record: JobRecord = {
      id,
      sessionId: spec.sessionId,
      consoleName,
      command: spec.command,
      mode,
      status: 'queued',
      t0: this.nowFn(),
      logPath: pathJoin(this.jobsDirFor(spec.sessionId), id + '.log'),
    };
    const j: JobInternal = {
      record,
      timeoutMs: typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : undefined,
      tailLinesN: positiveOr(spec.tailLines, DEFAULT_TAIL_LINES),
      onComplete: mode === 'async-notify' && typeof onComplete === 'function' ? onComplete : null,
      done: Promise.resolve(),
      doneResolve: (): void => undefined,
      cmdDone: Promise.resolve(),
      cmdDoneResolve: (): void => undefined,
      armed: false,
      finalized: false,
      killPhase: null,
      forceStatus: null,
      downgradeReason: null,
      sentinelExit: null,
      shellExitCode: null,
      writeFailed: false,
      timer1: null,
      timer2: null,
      logFd: null,
      outputText: '',
      logBytes: 0,
      expiresAt: 0,
      notified: false,
      started: false,
      flushHook: null,
    };
    j.done = new Promise<void>((resolve) => {
      j.doneResolve = resolve;
    });
    j.cmdDone = new Promise<void>((resolve) => {
      j.cmdDoneResolve = resolve;
    });
    this.jobs.set(id, j);

    if (this.runningCount >= this.maxJobs) {
      if (this.queue.length >= this.maxQueue) {
        this.jobs.delete(id);
        throw new ConsolePoolBusyError({
          error: {
            code: 'CONSOLE_POOL_BUSY',
            message: 'console pool busy: ' + this.runningCount + '/' + this.maxJobs + ' running, ' + this.queue.length + '/' + this.maxQueue + ' queued',
            busy: this.runningCount,
            queued: this.queue.length,
            maxJobs: this.maxJobs,
          },
        });
      }
      this.queue.push(j);
    } else {
      this.startJob(j);
    }

    if (mode === 'sync') {
      await j.done;
      return this.buildResult(j);
    }
    const receipt: ConsoleRunResult = {
      jobId: id,
      status: j.record.status,
      output: '',
      truncated: false,
      logPath: record.logPath,
      expiresAt: this.expiresAtFrom(this.nowFn()),
    };
    receipt.accepted = true;
    return receipt;
  }

  // ---------- §8.2 状态查询 ----------

  /**
   * 增量读取（§8.2 console_status(jobId, since)）：newOutput = 自 since 字节偏移
   * 起的新增输出（文本已解码）；nextOffset = 全量日志当前字节长度；done = 终态
   * （终态后轮询停止）。job 不存在/已过 F11 保留期 → throw（壳层映射为工具错误）。
   */
  status(jobId: string, sinceOffset = 0): ConsoleStatusResult {
    this.assertNotDisposed();
    this.gcExpired();
    this.sweepIdleShells();
    const j = this.jobs.get(jobId);
    if (j === undefined) throw new Error('agentos console: job not found: ' + jobId);
    const read = this.readLogFrom(j.record.logPath, sinceOffset);
    return {
      job: { ...j.record },
      newOutput: read.text,
      nextOffset: read.nextOffset,
      done: isTerminal(j.record.status),
    };
  }

  // ---------- §8.2 F12 归档互锁 ----------

  /** 在途 job 清单（壳层挂 workspace/session-activity waterfall 阻止归档）。 */
  sessionActivityProbe(sessionId: string): ArchiveProbeItem[] {
    this.assertNotDisposed();
    this.gcExpired();
    this.sweepIdleShells();
    const t = this.nowFn();
    const out: ArchiveProbeItem[] = [];
    for (const j of this.jobs.values()) {
      if (j.record.sessionId === sessionId && !isTerminal(j.record.status)) {
        out.push({ jobId: j.record.id, elapsedMs: Math.max(0, t - j.record.t0) });
      }
    }
    return out;
  }

  /**
   * 归档排水（归档必然发生时调用）：至多等 archiveBlockMaxMs 让在途 job 收场；
   * 超窗者强杀 + 结果落盘保留 + 终态 downgraded('archive-timeout') + 不回投。
   * 排水开始即把会话记入 gone——窗内自然完成的 job 同样降级不回投（§8.2：
   * job 完成时会话已归档则 steer 无处投递，同样降级）。
   */
  async beginArchiveDrain(sessionId: string): Promise<void> {
    this.assertNotDisposed();
    this.gcExpired();
    this.sweepIdleShells();
    this.gone.add(sessionId);
    const inflight = this.inflightOf(sessionId);
    if (inflight.length === 0) return;
    const waitMs = Math.max(0, this.archiveBlockMaxMs);
    await Promise.race([
      Promise.all(inflight.map((j) => j.done)),
      new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs);
      }),
    ]);
    for (const j of this.inflightOf(sessionId)) {
      j.forceStatus = 'downgraded';
      j.downgradeReason = 'archive-timeout';
      this.finalize(j);
    }
    for (const sh of [...this.shells.values()]) {
      if (sh.sessionId === sessionId) this.destroyShell(sh);
    }
  }

  // ---------- §8.2 会话级联 ----------

  /** 会话销毁 → 级联杀壳 + 在途 job 收 killed（回投抑制，downgraded='session-gone'）。 */
  killSession(sessionId: string): void {
    this.assertNotDisposed();
    this.gcExpired();
    this.sweepIdleShells();
    this.gone.add(sessionId);
    for (const sh of [...this.shells.values()]) {
      if (sh.sessionId === sessionId) this.destroyShell(sh);
    }
    for (const j of this.inflightOf(sessionId)) {
      j.forceStatus = 'killed';
      j.downgradeReason = 'session-gone';
      this.finalize(j);
    }
  }

  // ---------- 内部：job 生命周期 ----------

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error('agentos console: host disposed');
  }

  private startJob(j: JobInternal): void {
    j.started = true;
    this.runningCount++;
    j.record.status = 'running';
    j.record.startedAt = this.nowFn();
    void this.execJob(j);
  }

  /** 领壳 → 壳级串行链上跑命令（领壳失败 = job failed，不炸池）。 */
  private async execJob(j: JobInternal): Promise<void> {
    const sh = await this.acquireShell(j.record.sessionId, j.record.consoleName);
    if (j.finalized) return;
    if (this.disposed) {
      j.forceStatus = 'killed';
      this.finalize(j);
      return;
    }
    if (sh === null) {
      this.appendJobLine(j, '[agentos] console: shell spawn failed（候选壳全部不可用）');
      j.writeFailed = true;
      this.finalize(j);
      return;
    }
    sh.waiters++;
    try {
      await (sh.chain = sh.chain.then(() => this.runCommandOn(sh, j)));
    } finally {
      sh.waiters--;
    }
  }

  /** 单命令执行（壳级串行链上跑；完成路由 = 哨兵行 / 壳 exit / 外力 finalize）。 */
  private async runCommandOn(sh: ShellInternal, j: JobInternal): Promise<void> {
    if (j.finalized) return;
    if (this.disposed) {
      j.forceStatus = 'killed';
      this.finalize(j);
      return;
    }
    sh.busy = true;
    sh.currentJob = j;
    this.openLog(j);
    j.flushHook = (): void => {
      const restOut = sh.outSplit.flush();
      if (restOut !== null) this.appendJobLine(j, restOut);
      const restErr = sh.errSplit.flush();
      if (restErr !== null) this.appendJobLine(j, restErr);
    };
    const line = submissionLine(j.record.command, sh.win);
    let wrote = true;
    try {
      sh.proc.stdin.write(line + '\n');
    } catch {
      wrote = false;
    }
    j.armed = true;
    if (!wrote) {
      this.appendJobLine(j, '[agentos] console: shell stdin closed（壳已亡，命令未提交）');
      j.writeFailed = true;
      this.finalize(j);
    } else {
      this.armTimers(sh, j);
    }
    await j.cmdDone;
    sh.busy = false;
    sh.currentJob = null;
    sh.lastUsed = this.nowFn();
    this.finalize(j);
  }

  /** 两段超时（§8.2）：timeoutMs → 优雅杀 → graceMs → 强杀并立收 killed。 */
  private armTimers(sh: ShellInternal, j: JobInternal): void {
    const timeoutMs = j.timeoutMs;
    if (timeoutMs === undefined) return;
    j.timer1 = setTimeout(() => {
      j.killPhase = 'grace';
      try {
        sh.proc.killGraceful();
      } catch {
        // 壳已亡：exit 路由会收场
      }
      j.timer2 = setTimeout(() => {
        j.killPhase = 'force';
        try {
          sh.proc.killForce();
        } catch {
          // 同上
        }
        this.finalize(j);
      }, this.graceMs);
    }, timeoutMs);
  }

  /**
   * job 收终态（幂等闸，见 JobInternal.finalized）。状态映射见文件头「状态映射
   * 约定」；async-notify 恰一次；回投抑制条件 = downgraded 字段已置或 disposed。
   */
  private finalize(j: JobInternal): void {
    if (j.finalized) return;
    j.finalized = true;
    if (j.timer1 !== null) {
      clearTimeout(j.timer1);
      j.timer1 = null;
    }
    if (j.timer2 !== null) {
      clearTimeout(j.timer2);
      j.timer2 = null;
    }
    try {
      j.flushHook?.();
    } catch {
      // 冲洗失败不阻断收场
    }
    j.flushHook = null;
    this.closeLog(j);
    const rec = j.record;
    rec.finishedAt = this.nowFn();
    if (j.forceStatus === 'downgraded') {
      rec.status = 'downgraded';
      rec.exitCode = null;
      if (rec.downgraded === undefined) rec.downgraded = j.downgradeReason ?? 'archive-timeout';
    } else if (j.forceStatus === 'killed') {
      rec.status = 'killed';
      rec.exitCode = null;
      if (rec.downgraded === undefined && j.downgradeReason !== null) rec.downgraded = j.downgradeReason;
    } else if (j.killPhase !== null) {
      rec.status = 'killed';
      rec.exitCode = null;
    } else if (j.writeFailed) {
      rec.status = 'failed';
      rec.exitCode = null;
    } else {
      const code = j.sentinelExit !== null ? j.sentinelExit : j.shellExitCode;
      rec.exitCode = code;
      rec.status = code === 0 ? 'completed' : 'failed';
    }
    if (j.onComplete !== null && rec.downgraded === undefined && this.gone.has(rec.sessionId)) {
      rec.downgraded = 'session-gone';
    }
    j.expiresAt = this.expiresAtFrom(rec.finishedAt);
    if (j.onComplete !== null && rec.downgraded === undefined && !this.disposed) {
      j.onComplete(this.buildNotifyPayload(j));
    }
    j.notified = true;
    const qi = this.queue.indexOf(j);
    if (qi >= 0) this.queue.splice(qi, 1);
    if (j.started) this.runningCount--;
    j.doneResolve();
    j.cmdDoneResolve();
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (this.runningCount < this.maxJobs && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next !== undefined && !next.finalized) this.startJob(next);
    }
  }

  private inflightOf(sessionId: string): JobInternal[] {
    const out: JobInternal[] = [];
    for (const j of this.jobs.values()) {
      if (j.record.sessionId === sessionId && !j.finalized) out.push(j);
    }
    return out;
  }

  // ---------- 内部：持久壳池 ----------

  /** 领壳：取活壳 / 等在建壳 / 拉新壳（候选回退 pwsh→powershell）。null = 全灭。 */
  private async acquireShell(sessionId: string, consoleName: string): Promise<ShellInternal | null> {
    const key = shellKeyOf(sessionId, consoleName);
    const existing = this.shells.get(key);
    if (existing !== undefined && !existing.dead) return existing;
    const inflight = this.pendingShells.get(key);
    if (inflight !== undefined) return inflight;
    const creating = this.spawnShell(sessionId, consoleName, key).finally(() => {
      this.pendingShells.delete(key);
    });
    this.pendingShells.set(key, creating);
    return creating;
  }

  private async spawnShell(sessionId: string, consoleName: string, key: string): Promise<ShellInternal | null> {
    const candidates: Array<{ command: string; args: readonly string[] }> = this.isWindows
      ? [
          { command: 'pwsh', args: PS_ARGS },
          { command: 'powershell', args: PS_ARGS },
        ]
      : [{ command: 'bash', args: BASH_ARGS }];
    for (const candidate of candidates) {
      if (this.disposed) return null;
      let proc: ConsoleProcess;
      try {
        proc = this.spawnFn(candidate.command, candidate.args, { cwd: process.cwd(), env: {} });
      } catch {
        continue;
      }
      const sh: ShellInternal = {
        key,
        sessionId,
        consoleName,
        proc,
        pid: typeof proc.pid === 'number' ? proc.pid : null,
        win: this.isWindows,
        outDec: createUtf8Decoder(),
        errDec: createUtf8Decoder(),
        outSplit: createLineSplitter(),
        errSplit: createLineSplitter(),
        currentJob: null,
        initResolve: null,
        busy: false,
        waiters: 0,
        lastUsed: this.nowFn(),
        dead: false,
        chain: Promise.resolve(),
      };
      this.wireShell(sh);
      const ok = await this.handshake(sh);
      if (ok && !sh.dead && !this.disposed) {
        this.shells.set(key, sh);
        if (sh.pid !== null) this.ledger?.register({ pid: sh.pid, sessionId, consoleName, startedAt: this.nowFn() });
        return sh;
      }
      this.destroyShell(sh);
    }
    return null;
  }

  /** 握手：提交就绪确认行，哨兵回包 = 就绪；exit/error/超时 = 该候选废弃。 */
  private handshake(sh: ShellInternal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        sh.initResolve = null;
        resolve(ok && !sh.dead);
      };
      sh.initResolve = done;
      let wrote = true;
      try {
        sh.proc.stdin.write(handshakeLine(sh.win) + '\n');
      } catch {
        wrote = false;
      }
      if (!wrote) {
        done(false);
        return;
      }
      const guard = setTimeout(() => done(false), INIT_HANDSHAKE_TIMEOUT_MS);
    });
  }

  private wireShell(sh: ShellInternal): void {
    sh.proc.stdout.on('data', (chunk: Buffer) => {
      const text = sh.outDec.push(chunk);
      for (const line of sh.outSplit.push(text)) this.routeLine(sh, line, false);
    });
    sh.proc.stderr.on('data', (chunk: Buffer) => {
      const text = sh.errDec.push(chunk);
      for (const line of sh.errSplit.push(text)) this.routeLine(sh, line, true);
    });
    sh.proc.on('exit', (code: number | null) => this.onShellExit(sh, code));
    sh.proc.on('error', (err: Error) => this.onShellError(sh, err));
  }

  /** 行路由：init 握手哨兵 / 当前 job 的输出与哨兵 / 无人认领的游离输出丢弃。 */
  private routeLine(sh: ShellInternal, line: string, fromStderr: boolean): void {
    const j = sh.currentJob;
    if (j === null) {
      if (sh.initResolve !== null && !fromStderr) {
        const m = EXIT_SENTINEL_RE.exec(line);
        if (m !== null) {
          const resolve = sh.initResolve;
          sh.initResolve = null;
          resolve(true);
        }
      }
      return;
    }
    if (!fromStderr && j.armed) {
      const m = EXIT_SENTINEL_RE.exec(line);
      if (m !== null && m[1] !== undefined) {
        j.sentinelExit = Number(m[1]);
        j.cmdDoneResolve();
        return;
      }
    }
    this.appendJobLine(j, line);
  }

  private onShellExit(sh: ShellInternal, code: number | null): void {
    const j = sh.currentJob;
    sh.currentJob = null;
    if (!sh.dead) {
      sh.dead = true;
      this.shells.delete(sh.key);
      if (sh.pid !== null) this.ledger?.unregister(sh.pid);
    }
    if (sh.initResolve !== null) {
      const resolve = sh.initResolve;
      sh.initResolve = null;
      resolve(false);
    }
    if (j !== null && !j.finalized) {
      try {
        j.flushHook?.();
      } catch {
        // 冲洗失败不阻断收场
      }
      j.shellExitCode = code;
      j.cmdDoneResolve();
    }
  }

  private onShellError(sh: ShellInternal, err: Error): void {
    const j = sh.currentJob;
    sh.currentJob = null;
    if (!sh.dead) {
      sh.dead = true;
      this.shells.delete(sh.key);
      if (sh.pid !== null) this.ledger?.unregister(sh.pid);
    }
    if (sh.initResolve !== null) {
      const resolve = sh.initResolve;
      sh.initResolve = null;
      resolve(false);
    }
    if (j !== null && !j.finalized) {
      this.appendJobLine(j, '[agentos] console: shell error: ' + (err && typeof err.message === 'string' ? err.message : String(err)));
      j.writeFailed = true;
      this.finalize(j);
    }
  }

  /** 杀壳并出池（强杀；台账注销）。自然死亡走 onShellExit 的对称路径。 */
  private destroyShell(sh: ShellInternal): void {
    if (sh.dead) return;
    sh.dead = true;
    this.shells.delete(sh.key);
    if (sh.pid !== null) this.ledger?.unregister(sh.pid);
    try {
      sh.proc.killForce();
    } catch {
      // 已亡：忽略
    }
  }

  /** 闲置回收（惰性：各入口顺手扫；busy 或有排队者的壳不收）。 */
  private sweepIdleShells(): void {
    const t = this.nowFn();
    for (const sh of [...this.shells.values()]) {
      if (!sh.dead && !sh.busy && sh.waiters === 0 && t - sh.lastUsed > this.idleShellTtlMs) {
        this.destroyShell(sh);
      }
    }
  }

  // ---------- 内部：输出捕获 ----------

  /** §9.4 seam：jobsDirOf(sessionId) → null/缺省回退 <fallbackRoot>/fallback/jobs。 */
  private jobsDirFor(sessionId: string): string {
    const viaSeam = this.jobsDirOfFn?.(sessionId);
    if (typeof viaSeam === 'string' && viaSeam !== '') return viaSeam;
    return pathJoin(this.fallbackRoot, 'fallback', 'jobs');
  }

  private openLog(j: JobInternal): void {
    try {
      fsMkdirSync(pathDirname(j.record.logPath), { recursive: true });
      j.logFd = fsOpenSync(j.record.logPath, 'a');
    } catch {
      j.logFd = null; // 磁盘病不炸命令执行；status 对缺文件返回空增量
    }
  }

  private appendJobLine(j: JobInternal, line: string): void {
    j.outputText += line + '\n';
    if (j.logFd !== null) {
      try {
        j.logBytes += fsWriteSync(j.logFd, line + '\n', null, 'utf8');
      } catch {
        // 单次写失败容忍：内存态仍完整（status 增量以文件为准）
      }
    }
  }

  private closeLog(j: JobInternal): void {
    if (j.logFd !== null) {
      try {
        fsCloseSync(j.logFd);
      } catch {
        // 已被外层关闭：忽略
      }
      j.logFd = null;
    }
  }

  private readLogFrom(path: string, offset: number): { text: string; nextOffset: number } {
    let fd: number;
    try {
      fd = fsOpenSync(path, 'r');
    } catch {
      return { text: '', nextOffset: Math.max(0, offset) };
    }
    try {
      const size = fsFstatSync(fd).size;
      const from = Number.isFinite(offset) && offset >= 0 && offset <= size ? Math.floor(offset) : 0;
      const len = size - from;
      if (len <= 0) return { text: '', nextOffset: size };
      const buf = Buffer.alloc(len);
      fsReadSync(fd, buf, 0, len, from);
      return { text: buf.toString('utf8'), nextOffset: size };
    } catch {
      return { text: '', nextOffset: Math.max(0, offset) };
    } finally {
      try {
        fsCloseSync(fd);
      } catch {
        // 忽略
      }
    }
  }

  // ---------- 内部：F11 保留期 GC ----------

  private expiresAtFrom(t: number): number {
    return t + this.retentionH * 3_600_000;
  }

  /** 过期结果惰性 GC（F11）：只回收 job 记录；日志盘面归 scratch TTL（§9.4）管。 */
  private gcExpired(): void {
    const t = this.nowFn();
    for (const [id, j] of [...this.jobs.entries()]) {
      if (isTerminal(j.record.status) && j.expiresAt > 0 && j.expiresAt <= t) this.jobs.delete(id);
    }
  }

  // ---------- 内部：结果组装 ----------

  private buildResult(j: JobInternal): ConsoleRunResult {
    const crop = tailLines(j.outputText, j.tailLinesN);
    return {
      jobId: j.record.id,
      status: j.record.status,
      exitCode: j.record.exitCode !== undefined ? j.record.exitCode : null,
      output: crop.output,
      truncated: crop.truncated,
      logPath: j.record.logPath,
      expiresAt: j.expiresAt,
    };
  }

  private buildNotifyPayload(j: JobInternal): ConsoleNotifyPayload {
    const crop = tailLines(j.outputText, j.tailLinesN);
    return {
      job: { ...j.record },
      output: crop.output,
      truncated: crop.truncated,
      expiresAt: j.expiresAt,
    };
  }

  private newJobId(): string {
    this.jobSeq++;
    return 'job-' + this.jobSeq.toString(36) + '-' + this.nowFn().toString(36) + '-' + Math.floor(this.randFn() * 0xffffffff).toString(36);
  }
}

/** 壳池键：sessionId × consoleName（NUL 分隔——sessionId 语法上不含 NUL）。 */
function shellKeyOf(sessionId: string, consoleName: string): string {
  return sessionId + '\u0000' + consoleName;
}
