/**
 * pool.ts — MemPool 内存池内核（设计书 §9「工作区即 RAM」，P6 内核）。
 *
 * 重建注记（2026-10-13 勘误横幅）：P6 批次 2026-10-11 目录改名事故丢失，本文件
 * 自 v0.7.0 起按冻结契约 src/mem/types.ts 重建，规格 = DESIGN.md §9 全节。
 *
 * 存储层次（§9 头）：寄存器 ≈ LLM 上下文（最小最快最贵）｜内存 ≈ .agent-mem/
 * （快、易失、有配额）｜磁盘 ≈ 工作区正式文件（持久，需显式 msync = mem_persist）
 * ｜磁带 ≈ git/归档。本内核实现「内存」层：易失、有配额、归档即释放。
 *
 * 条款 ↔ 实现对照（DESIGN §9）：
 *   §9.1 布局            构造建 root/{sessions,shared,pool.json}；会话首用时建
 *                        sessions/<sid>/{scratch,pages,meta.json}；swap/ 与
 *                        checkpoints/ 为 P9 项不建（简化驱逐无 swap，两级驱逐/
 *                        COW/slab/公平驱逐均 P9，见 §9.3 分期注记）。meta.json =
 *                        页表（name→bytes/atime/refs/evicted；path 由 name 重组，
 *                        root 可搬移）。pool.json = 全局台账（会话登记 + 共享段 +
 *                        驱逐计数 + 生效配额表）。
 *   §9.2 syscall 面      alloc/read/write/free/persist/share/retainShare/
 *                        releaseShare/readShare/gc/gcSession/reclaimOrphans/stat/
 *                        scratchJobsDir。全部返回结构化结果或错误体（MemErrorBody
 *                        同形，与 BACKPRESSURE/QUEUE_TIMEOUT 同族）；运行时失败
 *                        绝不 throw（仅程序误用如负数 bytes 抛 TypeError）。
 *   §9.3-1 配额          workingSetMB 512 默认 / poolLimitMB 4096 默认；超限
 *                        MEM_OOM 附 usage；判定口径「超出才拒」——恰等额放行。
 *                        记账单位 = 具名页 + 共享段（登记内存）；scratch 为匿名
 *                        页不计账（其增长由 TTL GC 与简化驱逐管束，P6 简化模型）。
 *   §9.3-3 生命周期 GC   gcSession 整空间清扫（「归档即释放」的实现点；挂点
 *                        workspace/session-stop 留壳层）；shared 段 refcount
 *                        到 0 回收（releaseShare）。
 *   §9.3-7 孤儿回收      reclaimOrphans = pool.json 台账 ∪ 磁盘扫描双对照取
 *                        并集、减存活清单（aliveSessions 注入；缺省全收——
 *                        standalone 语义）。台账只认 pool.json 登记项：磁盘上
 *                        未登记的 sessions/<sid> = mkdir 后 flush 前崩溃窗口的
 *                        孤儿信号，加载时故意不并入台账（保住孤儿信号）。
 *   §9.3 简化驱逐        任何使水位上升的操作（alloc/write/share）后检查水位
 *                        > pressureLevel(0.9) → 只删全池 TTL 过期 scratch
 *                        （pressureSweeps 计数）。无 swap。
 *   §9.4 咬合            scratchJobsDir(sid) 供 console jobsDirOf 接线（两内核
 *                        互不 import，壳层桥接；非法会话返回 null → console 回退
 *                        自管目录）。mem_persist 的 dsh-fs 观测闸门留壳层：内核
 *                        只做池内路径逃逸拒绝 + destPath 基本检查（非空/无 NUL/
 *                        不得落在池内）。
 *   §9.4 安全            会话 id / 页名 / destPath 三路白名单校验（安全段正则 +
 *                        Windows 保留名 + 池内包含判定），E12-⑥ `../` 逃逸被拒；
 *                        清理逻辑（gc/gcSession/reclaimOrphans/补偿队列）只触及
 *                        root 内路径，绝不触及 root 外。
 *
 * 拍板（重建时的语义裁定，均为加法式澄清、不改契约字段）：
 *   1. persist = 复制不是移动（显式拷贝出池，源页保留——「要留下」语义下删源
 *      反直觉；如需 move，壳层 persist 后自行 mem_free）。
 *   2. share = 复制升入 shared/（源页保留；段计入全局用量并受 poolLimit 约束）；
 *      shareId = 'sh-' + 6 位序号，序号持久化防重启撞号；分享者隐含持 1 个引用。
 *   3. write 需先 alloc（store 到未映射页 = segfault → MEM_NOT_FOUND）；write
 *      使页增大时按增量重查配额（cgroup charge 语义，拒绝时旧数据原样保留）；
 *      read 刷新 atime（LRU 数据源）但落盘惰性——读不触发磁盘写。
 *   4. EBUSY 家族（EBUSY/EPERM/ENOTEMPTY，Windows 文件占用）的删除失败一律进
 *      内存补偿队列延迟重删（每次 syscall 入口顺手 drain），绝不外抛；MEM_EBUSY
 *      错误码保留给 persist 目标侧占用等同步占用失败。persist 其余 IO 失败用
 *      加法错误码 MEM_IO（冻结枚举缺通用 IO 码——加法扩展，已在批次报告声明）。
 *   5. pool.json / meta.json 均 temp+rename 原子写（Windows 安全——半截文件只会
 *      出现在 .tmp）；损坏 → 空账重开 + corrupt 计数不 throw（仿 budget.ts
 *      损坏防线）；落盘失败计数不抛（「落盘失败不 throw 内存先行」）。
 *
 * 零运行时依赖：仅 node:fs / node:path；不 import 内核其他模块；契约类型走
 * `import type`（编译期 only，见 src/mem/types.ts 头注）。
 */
import * as fs from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { MemErrorBody, MemIo, MemPageMeta, MemPoolOptions, MemPoolStat } from './types.js';

// ---------- 加法扩展类型（契约加法，未改冻结字段） ----------

/** persist 目标侧通用 IO 失败（冻结枚举 MEM_OOM/NOT_FOUND/NAME_TAKEN/PATH_ESCAPE/EBUSY 之外的加法码）。 */
export interface MemIoErrorBody {
  error: {
    code: 'MEM_IO';
    message: string;
    /** 失败路径（页路径或 destPath）。 */
    path?: string;
  };
}

/** syscall 统一结果：成功载荷 | 结构化错误体（绝不 throw）。 */
export type MemResult<T> = T | MemErrorBody | MemIoErrorBody;

/** 判定 syscall 返回值是否为结构化错误体（MemErrorBody 同形判定）。 */
export function isMemError(v: unknown): v is MemErrorBody | MemIoErrorBody {
  if (typeof v !== 'object' || v === null) return false;
  const code = (v as { error?: { code?: unknown } }).error?.code;
  return typeof code === 'string' && code.startsWith('MEM_');
}

/** mem_read / readShare 选项。 */
export interface MemReadOpts {
  /** 截断保护：最多返回多少字节（防 OOM 读大页，§9.2 read 注）。 */
  maxBytes?: number;
  /** 数据形态：缺省 'buffer'（二进制安全）；'utf8' 返回解码字符串。 */
  encoding?: 'utf8' | 'buffer';
}

/** mem_write 选项。 */
export interface MemWriteOpts {
  /** 单次写入上限保护：data 超限拒绝（MEM_OOM 附 usage），页内容不变。 */
  maxBytes?: number;
}

/** mem_alloc 成功载荷。 */
export interface MemAllocResult {
  ok: true;
  /** 页元数据快照（契约 MemPageMeta）。 */
  page: MemPageMeta;
}

/** mem_read 成功载荷。 */
export interface MemReadResult {
  ok: true;
  name: string;
  /** 页全量字节（含被截断部分——记账口径）。 */
  size: number;
  /** true = 因 maxBytes 截断，data 仅前 maxBytes 字节。 */
  truncated: boolean;
  data: string | Buffer;
  /** 本次访问时刻（注入时钟；LRU 数据源）。 */
  atime: number;
}

/** mem_write 成功载荷。 */
export interface MemWriteResult {
  ok: true;
  name: string;
  /** 写后页字节。 */
  bytes: number;
  /** 写前页字节（增量配额记账用）。 */
  prevBytes: number;
}

/** mem_free 成功载荷。 */
export interface MemFreeResult {
  ok: true;
  name: string;
  /** 剩余引用数（0 = 已真删）。 */
  refs: number;
  /** 本次是否真删（refs 减到 0）。 */
  deleted: boolean;
}

/** addRef 成功载荷（加法 API：页引用 +1，供「free 到 >0 保留」语义成立）。 */
export interface MemAddRefResult {
  ok: true;
  name: string;
  refs: number;
}

/** mem_persist 成功载荷（唯一持久化通道，msync 语义——复制出池，源页保留）。 */
export interface MemPersistResult {
  ok: true;
  name: string;
  /** 解析后的绝对目的地（池外）。 */
  destPath: string;
  bytes: number;
}

/** mem_share 成功载荷。 */
export interface MemShareResult {
  ok: true;
  shareId: string;
  /** 段字节（复制升入，全局用量等量增加）。 */
  bytes: number;
}

/** retainShare / releaseShare 成功载荷。 */
export interface MemShareRefResult {
  ok: true;
  shareId: string;
  /** 剩余引用数。 */
  refs: number;
  /** 仅 releaseShare：本次是否回收段（refs 到 0）。 */
  reclaimed?: boolean;
}

/** readShare 成功载荷。 */
export interface MemShareReadResult {
  ok: true;
  shareId: string;
  size: number;
  truncated: boolean;
  data: string | Buffer;
}

/** mem_gc 成功载荷。 */
export interface MemGcResult {
  ok: true;
  /** 本次真删的 TTL 过期 scratch 文件数（EBUSY 入队者不计）。 */
  scratchExpired: number;
  /** 兜底清掉的零引用/失效页表项数（正常路径为 0）。 */
  pagesFreed: number;
  /** 具名页释放字节（scratch 匿名页不计账）。 */
  freedBytes: number;
}

/** gcSession 成功载荷（§9.3-3 整空间清扫）。 */
export interface MemGcSessionResult {
  ok: true;
  sessionId: string;
  /** 具名页释放字节。 */
  freedBytes: number;
  /** 清掉的页表项数。 */
  pagesFreed: number;
  /** 清掉的 scratch 文件数（含 jobs 日志）。 */
  scratchFiles: number;
}

/** reclaimOrphans 成功载荷（§9.3-7 台账 ∪ 磁盘双对照）。 */
export interface MemReclaimResult {
  ok: true;
  /** 回收的会话 id 清单（并集减存活清单）。 */
  reclaimed: string[];
  /** 具名页释放字节合计。 */
  freedBytes: number;
}

/** 内核诊断计数（加法观测面；MemPoolStat 之外的落盘健康视图，仿 budget persist 计数）。 */
export interface MemPoolDiag {
  root: string;
  /** 原子写成功次数（pool.json + meta.json 合计）。 */
  saves: number;
  /** 落盘失败次数（不抛，操作先行）。 */
  errors: number;
  /** 台账/页表损坏次数（空账重开）。 */
  corrupt: number;
  /** 补偿删除队列深度（= stat().pendingDeletes）。 */
  pendingDeletes: number;
  /** 共享段序号当前值（shareId 生成源）。 */
  shareSeq: number;
}

// ---------- 内部形状 ----------

/** pool.json 台账（落盘形状；§9.1「全局水位、配额表、驱逐统计」+ 会话/共享段登记）。 */
interface PoolLedger {
  version: 1;
  quotas: { workingSetMB: number; poolLimitMB: number; scratchTtlH: number; pressureLevel: number };
  sessions: Record<string, { bytes: number; pages: number }>;
  shared: Record<string, { fromSession: string; name: string; bytes: number; refs: number; atime: number }>;
  shareSeq: number;
  counters: { scratchExpired: number; gcRuns: number; orphansReclaimed: number; pressureSweeps: number };
}

/** 共享段内存态。 */
interface SharedSeg {
  shareId: string;
  fromSession: string;
  name: string;
  bytes: number;
  refs: number;
  atime: number;
}

/** 驱逐/回收计数（随 pool.json 持久——跨重启保留「驱逐历史」）。 */
interface EvictionCounters {
  scratchExpired: number;
  gcRuns: number;
  orphansReclaimed: number;
  pressureSweeps: number;
}

const MB = 1024 * 1024;
const EMPTY_BUF = Buffer.alloc(0);
const EMPTY_ALIVE: ReadonlySet<string> = new Set<string>();

/** 安全段名（会话 id 与页名共用）：单路径段、无分隔符/盘符/NUL，E12-⑥ `../` 天然被拒。 */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Windows 保留设备名（NUL/CON/COM1……即使带扩展名也不安全）。 */
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
/** shareId 形状（opaque 句柄，不合法一律 NOT_FOUND，不泄露路径语义）。 */
const SHARE_ID = /^sh-\d{1,9}$/;

function isSafeSegment(s: unknown): s is string {
  return typeof s === 'string' && SAFE_SEGMENT.test(s) && !WINDOWS_RESERVED.test(s);
}

/** EBUSY 家族：Windows 文件占用的三个常见 errno——删除失败进补偿队列的判据。 */
function isBusyCode(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY';
}

function errnoMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** 缺省 io = node:fs 真实现（结构化最小面，契约 MemIo 同形）。 */
const nodeIo: MemIo = {
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  writeFileSync: (p, d) => fs.writeFileSync(p, d),
  readFileSync: ((p: string, enc?: string) =>
    enc === 'utf8' ? fs.readFileSync(p, { encoding: 'utf8' }) : fs.readFileSync(p)) as unknown as MemIo['readFileSync'],
  appendFileSync: (p, d) => fs.appendFileSync(p, d),
  renameSync: (f, t) => fs.renameSync(f, t),
  rmSync: (p, o) => fs.rmSync(p, o),
  existsSync: (p) => fs.existsSync(p),
  statSync: (p) => {
    const st = fs.statSync(p);
    return { size: st.size, mtimeMs: st.mtimeMs, isDirectory: () => st.isDirectory() };
  },
  readdirSync: (p) => fs.readdirSync(p) as string[],
};

// ---------- MemPool ----------

/**
 * MemPool — 内存池内核（§9.1 布局 + §9.2 全 syscall 面 + §9.3 P6 分期算法）。
 *
 * 调用方协议（壳层接线）：
 *   1. 按会话 cwd 解析 root = <workspace>/.agent-mem/，惰性建池（注册表在壳层）；
 *   2. 归档事件 workspace/session-stop → gcSession(sid)（归档即释放）；
 *   3. 插件启动 → reclaimOrphans()（等价 init 扫孤儿，§9.3-7）；
 *   4. console 的 jobsDirOf → scratchJobsDir(sid)（壳层桥接，两内核互不 import）。
 * 全部方法可注入 io/now/aliveSessions——单测零真实时钟、fake fs 或真实 tmpdir 双路。
 */
export class MemPool {
  private readonly rootDir: string;
  private readonly sessionsDir: string;
  private readonly sharedDir: string;
  private readonly poolJsonPath: string;

  private readonly workingSetBytes: number;
  private readonly poolLimitBytes: number;
  private readonly scratchTtlMs: number;
  private readonly pressureLevel: number;

  private readonly nowFn: () => number;
  private readonly io: MemIo;
  private readonly aliveFn: () => ReadonlySet<string>;

  /** 页表：sid → (name → page)。空 Map = 台账已登记但零页（跨重启续读口径）。 */
  private readonly pages = new Map<string, Map<string, MemPageMeta>>();
  /** 共享段表（shareId → 段）。 */
  private readonly shared = new Map<string, SharedSeg>();
  private shareSeq = 0;
  /** 驱逐/回收计数（持久化——stat 驱逐历史跨重启保留）。 */
  private readonly counters: EvictionCounters = { scratchExpired: 0, gcRuns: 0, orphansReclaimed: 0, pressureSweeps: 0 };
  /** 落盘健康计数（runtime；diag() 观测）。 */
  private saves = 0;
  private errors = 0;
  private corrupt = 0;
  /** EBUSY 补偿删除队列（内存；drain 顺手重删）。 */
  private readonly deleteQueue: string[] = [];

  constructor(opts: MemPoolOptions) {
    if (typeof opts.root !== 'string' || opts.root === '') {
      throw new TypeError('MemPool: root 必须为非空字符串路径');
    }
    this.rootDir = resolve(opts.root);
    this.sessionsDir = join(this.rootDir, 'sessions');
    this.sharedDir = join(this.rootDir, 'shared');
    this.poolJsonPath = join(this.rootDir, 'pool.json');

    const posNum = (v: number | undefined, dflt: number): number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : dflt;
    this.workingSetBytes = posNum(opts.workingSetMB, 512) * MB;
    this.poolLimitBytes = posNum(opts.poolLimitMB, 4096) * MB;
    this.scratchTtlMs = posNum(opts.scratchTtlH, 24) * 3600e3;
    this.pressureLevel =
      typeof opts.pressureLevel === 'number' && Number.isFinite(opts.pressureLevel) && opts.pressureLevel > 0 && opts.pressureLevel <= 1
        ? opts.pressureLevel
        : 0.9;

    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    this.io = opts.io ?? nodeIo;
    this.aliveFn = typeof opts.aliveSessions === 'function' ? opts.aliveSessions : () => EMPTY_ALIVE;

    // §9.1 布局：sessions/ + shared/ + pool.json；swap/ 与 checkpoints/ P9 前不建。
    this.io.mkdirSync(this.rootDir, { recursive: true });
    this.io.mkdirSync(this.sessionsDir, { recursive: true });
    this.io.mkdirSync(this.sharedDir, { recursive: true });
    this.loadExisting();
  }

  /** 池根绝对路径（壳层日志/诊断用）。 */
  get root(): string {
    return this.rootDir;
  }

  // ---------- §9.2 syscall 面 ----------

  /**
   * mem_alloc（mmap/ENOMEM）：开一页并按声明 bytes 预记账（mmap 预留语义；
   * write 时改记实际字节）。超会话配额或全局配额 → MEM_OOM 附 usage；重名 →
   * MEM_NAME_TAKEN。成功触发简化驱逐检查（水位上升操作）。
   */
  alloc(sessionId: string, name: string, bytes: number): MemResult<MemAllocResult> {
    this.drain();
    const sidErr = this.checkSegment(sessionId, 'sessionId');
    if (sidErr) return sidErr;
    const nameErr = this.checkSegment(name, 'name');
    if (nameErr) return nameErr;
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
      throw new TypeError('mem_alloc: bytes 必须为非负有限数');
    }
    if (this.pages.get(sessionId)?.has(name)) {
      return { error: { code: 'MEM_NAME_TAKEN', message: `mem_alloc: 页名已存在（会话 ${sessionId} 的 ${name}）` } };
    }
    const want = Math.floor(bytes);
    const oom = this.quotaCheck(sessionId, want, 0);
    if (oom) return oom; // 失败路径不登记会话（台账零污染）
    const map = this.ensureSession(sessionId);

    const pagesDir = this.ensureSessionDirs(sessionId).pagesDir;
    const abs = join(pagesDir, name);
    try {
      this.io.writeFileSync(abs, EMPTY_BUF); // mmap 预留：先落空页占位
    } catch (e) {
      return ioErrorBody(abs, e);
    }
    const page: MemPageMeta = { name, path: abs, bytes: want, atime: this.nowFn(), refs: 1, evicted: false };
    map.set(name, page);
    this.writeMetaJsonSafe(sessionId);
    this.sweepIfPressure();
    this.persistLedgerSafe();
    return { ok: true, page: { ...page } };
  }

  /**
   * mem_read（load）：读页数据 + 元数据。maxBytes 截断保护（防 OOM 读大页）。
   * 刷新 atime（LRU 数据源）但落盘惰性——读不触发磁盘写。
   */
  read(sessionId: string, name: string, opts: MemReadOpts = {}): MemResult<MemReadResult> {
    this.drain();
    const found = this.findPage(sessionId, name);
    if ('error' in found) return found;
    const page = found.page;
    const cap = checkCap(opts.maxBytes);
    if (cap instanceof Error) throw cap;
    let buf: Buffer;
    try {
      buf = this.io.readFileSync(page.path);
    } catch (e) {
      return ioErrorBody(page.path, e);
    }
    let truncated = false;
    if (cap !== null && buf.length > cap) {
      buf = buf.subarray(0, cap);
      truncated = true;
    }
    page.atime = this.nowFn();
    const data = opts.encoding === 'utf8' ? buf.toString('utf8') : buf;
    return { ok: true, name, size: page.bytes, truncated, data, atime: page.atime };
  }

  /**
   * mem_write（store）：整页覆写并更新 bytes/atime；页须先 alloc（未映射 →
   * MEM_NOT_FOUND）。页增大按增量重查配额（cgroup charge），拒绝时旧数据保留。
   * 成功触发简化驱逐检查。
   */
  write(sessionId: string, name: string, data: string | Buffer, opts: MemWriteOpts = {}): MemResult<MemWriteResult> {
    this.drain();
    const found = this.findPage(sessionId, name);
    if ('error' in found) return found;
    const { sid, page } = found;
    if (typeof data !== 'string' && !Buffer.isBuffer(data)) {
      throw new TypeError('mem_write: data 必须为 string 或 Buffer');
    }
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const cap = checkCap(opts.maxBytes);
    if (cap instanceof Error) throw cap;
    if (cap !== null && buf.length > cap) {
      return this.oomBody(sid, `mem_write: 写入 ${buf.length}B 超过 maxBytes 上限 ${cap}B`);
    }
    const prevBytes = page.bytes;
    const oom = this.quotaCheck(sid, buf.length, prevBytes);
    if (oom) return oom;
    try {
      this.io.writeFileSync(page.path, buf);
    } catch (e) {
      if (isBusyCode(e)) return ebusyBody(`mem_write: 目标页被占用（${errnoMessage(e)}）`, this.deleteQueue.length);
      return ioErrorBody(page.path, e);
    }
    page.bytes = buf.length;
    page.atime = this.nowFn();
    this.writeMetaJsonSafe(sid);
    this.sweepIfPressure();
    this.persistLedgerSafe();
    return { ok: true, name, bytes: buf.length, prevBytes };
  }

  /** 页引用 +1（加法 API：munmap 计数语义的另一半；fork 预留）。 */
  addRef(sessionId: string, name: string): MemResult<MemAddRefResult> {
    this.drain();
    const found = this.findPage(sessionId, name);
    if ('error' in found) return found;
    found.page.refs += 1;
    this.writeMetaJsonSafe(found.sid);
    return { ok: true, name, refs: found.page.refs };
  }

  /**
   * mem_free（munmap）：引用计数 -1，到 0 真删（rmSync；EBUSY 家族进补偿队列
   * 稍后重删，绝不外抛）；页表同步、台账落盘。
   */
  free(sessionId: string, name: string): MemResult<MemFreeResult> {
    this.drain();
    const found = this.findPage(sessionId, name);
    if ('error' in found) return found;
    const { sid, page } = found;
    page.refs -= 1;
    if (page.refs > 0) {
      this.writeMetaJsonSafe(sid);
      return { ok: true, name, refs: page.refs, deleted: false };
    }
    this.removePathEBusySafe(page.path); // EBUSY → 队列补偿，不外抛
    const map = this.pages.get(sid);
    map?.delete(name);
    this.writeMetaJsonSafe(sid);
    this.persistLedgerSafe();
    return { ok: true, name, refs: 0, deleted: true };
  }

  /**
   * mem_persist（msync）：唯一持久化通道——把池内页复制到工作区正式路径。
   * destPath 落在池内或为空 → 拒绝（PATH_ESCAPE）；父目录不存在时尝试创建；
   * 成功后源页保留（persist 是复制不是移动——拍板 1）；dsh-fs 观测闸门留壳层。
   */
  persist(sessionId: string, name: string, destPath: string): MemResult<MemPersistResult> {
    this.drain();
    const found = this.findPage(sessionId, name);
    if ('error' in found) return found;
    const page = found.page;
    if (typeof destPath !== 'string' || destPath === '' || destPath.includes('\0')) {
      return { error: { code: 'MEM_PATH_ESCAPE', message: 'mem_persist: destPath 必须为池外非空路径（不得含 NUL）', path: String(destPath) } };
    }
    const dest = resolve(destPath);
    if (this.isInsidePool(dest)) {
      return { error: { code: 'MEM_PATH_ESCAPE', message: 'mem_persist: destPath 落在池内（持久化目的地必须在 .agent-mem 之外）', path: dest } };
    }
    try {
      this.io.mkdirSync(dirname(dest), { recursive: true });
      this.io.writeFileSync(dest, this.io.readFileSync(page.path));
    } catch (e) {
      if (isBusyCode(e)) return ebusyBody(`mem_persist: 目的地被占用（${errnoMessage(e)}）`, this.deleteQueue.length);
      return ioErrorBody(dest, e);
    }
    page.atime = this.nowFn(); // 访问即刷新（内存态；落盘惰性）
    return { ok: true, name, destPath: dest, bytes: page.bytes };
  }

  /**
   * 池内判定（AG-24）：Windows 文件系统大小写不敏感——字符串前缀比较可用大小写
   * 变体绕过（persist 直写 pool.json/页文件毁台账）；\?\ 扩展长度前缀与
   * \.\ 设备命名空间会让规范化路径与 rootDir 字面量脱钩，一并拒绝。
   * POSIX 保留大小写敏感比较（Linux 大小写是两个不同目录）。
   */
  private isInsidePool(dest: string): boolean {
    if (dest.startsWith('\\\\?\\') || dest.startsWith('\\\\.\\')) return true;
    if (process.platform !== 'win32') return dest === this.rootDir || dest.startsWith(this.rootDir + sep);
    const d = dest.toLowerCase();
    const r = this.rootDir.toLowerCase();
    return d === r || d.startsWith(r + sep);
  }

  /**
   * mem_share（shm_open）：复制升入 shared/，返回 shareId；分享者隐含持 1 个
   * 引用（releaseShare 到 0 回收段）。段计入全局用量，受 poolLimit 约束。
   */
  share(sessionId: string, name: string): MemResult<MemShareResult> {
    this.drain();
    const found = this.findPage(sessionId, name);
    if ('error' in found) return found;
    const { sid, page } = found;
    if (this.usedBytes() + page.bytes > this.poolLimitBytes) {
      return this.oomBody(sid, `mem_share: 全局配额不足（段 ${page.bytes}B 升入后越界）`);
    }
    this.shareSeq += 1;
    const shareId = 'sh-' + String(this.shareSeq).padStart(6, '0');
    const dir = join(this.sharedDir, shareId);
    try {
      this.io.mkdirSync(dir, { recursive: true });
      this.io.writeFileSync(join(dir, 'data.bin'), this.io.readFileSync(page.path));
    } catch (e) {
      return ioErrorBody(dir, e);
    }
    this.shared.set(shareId, { shareId, fromSession: sid, name, bytes: page.bytes, refs: 1, atime: this.nowFn() });
    page.atime = this.nowFn();
    this.sweepIfPressure(); // 水位上升操作
    this.persistLedgerSafe();
    return { ok: true, shareId, bytes: page.bytes };
  }

  /** 共享段引用 +1。 */
  retainShare(shareId: string): MemResult<MemShareRefResult> {
    this.drain();
    const seg = this.shared.get(shareId);
    if (!seg) return notFoundBody(`mem_retainShare: 共享段不存在（${shareId}）`);
    seg.refs += 1;
    this.persistLedgerSafe();
    return { ok: true, shareId, refs: seg.refs };
  }

  /** 共享段引用 -1；到 0 回收段（§9.3-3；EBUSY 入补偿队列）。 */
  releaseShare(shareId: string): MemResult<MemShareRefResult> {
    this.drain();
    const seg = this.shared.get(shareId);
    if (!seg) return notFoundBody(`mem_releaseShare: 共享段不存在（${shareId}）`);
    seg.refs -= 1;
    if (seg.refs > 0) {
      this.persistLedgerSafe();
      return { ok: true, shareId, refs: seg.refs };
    }
    this.removePathEBusySafe(join(this.sharedDir, shareId)); // 整段目录递归删
    this.shared.delete(shareId);
    this.persistLedgerSafe();
    return { ok: true, shareId, refs: 0, reclaimed: true };
  }

  /** 读共享段（read 同款 maxBytes 截断；atime 内存态刷新）。 */
  readShare(shareId: string, opts: MemReadOpts = {}): MemResult<MemShareReadResult> {
    this.drain();
    const seg = this.shared.get(shareId);
    if (!seg) return notFoundBody(`mem_readShare: 共享段不存在（${shareId}）`);
    const cap = checkCap(opts.maxBytes);
    if (cap instanceof Error) throw cap;
    const dataPath = join(this.sharedDir, shareId, 'data.bin');
    let buf: Buffer;
    try {
      buf = this.io.readFileSync(dataPath);
    } catch (e) {
      return ioErrorBody(dataPath, e);
    }
    let truncated = false;
    if (cap !== null && buf.length > cap) {
      buf = buf.subarray(0, cap);
      truncated = true;
    }
    seg.atime = this.nowFn();
    const data = opts.encoding === 'utf8' ? buf.toString('utf8') : buf;
    return { ok: true, shareId, size: seg.bytes, truncated, data };
  }

  /**
   * mem_gc（malloc_trim）：手动回收 TTL 过期 scratch + 兜底清扫零引用页表项
   * （正常路径 free 到 0 即删，此处防御残留）。sessionId 缺省 = 全池。
   */
  gc(sessionId?: string): MemResult<MemGcResult> {
    this.drain();
    if (sessionId !== undefined) {
      const err = this.checkSegment(sessionId, 'sessionId');
      if (err) return err;
    }
    const targets = sessionId === undefined ? [...this.pages.keys()] : [sessionId];
    let scratchExpired = 0;
    let pagesFreed = 0;
    let freedBytes = 0;
    for (const sid of targets) {
      const map = this.pages.get(sid);
      let sessionFreed = 0;
      if (map) {
        for (const [name, page] of [...map]) {
          if (page.refs > 0 && !page.evicted) continue; // 兜底：只清零引用/失效项
          this.removePathEBusySafe(page.path);
          map.delete(name);
          pagesFreed += 1;
          freedBytes += page.bytes;
          sessionFreed += 1;
        }
        if (sessionFreed > 0) this.writeMetaJsonSafe(sid);
      }
      scratchExpired += this.sweepExpiredScratch(sid);
    }
    this.counters.gcRuns += 1;
    this.counters.scratchExpired += scratchExpired;
    this.persistLedgerSafe();
    return { ok: true, scratchExpired, pagesFreed, freedBytes };
  }

  /**
   * §9.3-3 整空间清扫（「归档即释放」的实现点；挂点 workspace/session-stop
   * 留壳层）：sessions/<sid> 整目录递归删 + 台账移除；shared 段不动。
   * EBUSY 时目录进补偿队列，台账先行移除——磁盘残留由 reclaimOrphans 双对照兜底。
   */
  gcSession(sessionId: string): MemResult<MemGcSessionResult> {
    this.drain();
    const segErr = this.checkSegment(sessionId, 'sessionId');
    if (segErr) return segErr;
    const dir = join(this.sessionsDir, sessionId);
    const map = this.pages.get(sessionId);
    let freedBytes = 0;
    let pagesFreed = 0;
    if (map) {
      for (const page of map.values()) {
        freedBytes += page.bytes;
        pagesFreed += 1;
      }
    }
    const scratchDir = join(dir, 'scratch');
    const scratchFiles = this.listFilesUnder(scratchDir).length;
    this.removePathEBusySafe(dir);
    this.pages.delete(sessionId); // 台账先行移除（自愈：残留目录归 reclaimOrphans）
    this.counters.gcRuns += 1;
    this.persistLedgerSafe();
    return { ok: true, sessionId, freedBytes, pagesFreed, scratchFiles };
  }

  /**
   * §9.3-7 孤儿回收：pool.json 台账 ∪ 磁盘扫描双对照取并集，减存活清单
   * （aliveSessions 注入；缺省全收——standalone）。磁盘有台账无 = mkdir 后
   * flush 前崩溃窗口；台账有磁盘无 = 漏发归档事件。两类都是孤儿。
   */
  reclaimOrphans(): MemReclaimResult {
    this.drain();
    const alive = this.aliveFn();
    const reclaimed: string[] = [];
    let freedBytes = 0;
    const union = new Set<string>([...this.listSessionDirsOnDisk(), ...this.pages.keys()]);
    for (const sid of union) {
      if (alive.has(sid)) continue;
      freedBytes += this.sessionBytesOf(sid);
      this.removePathEBusySafe(join(this.sessionsDir, sid));
      this.pages.delete(sid);
      reclaimed.push(sid);
    }
    this.counters.orphansReclaimed += reclaimed.length;
    if (reclaimed.length > 0) this.persistLedgerSafe();
    return { ok: true, reclaimed, freedBytes };
  }

  /**
   * mem_stat（top 内存区）：本会话用量 / 全局水位 / 驱逐历史（pool.json 同源，
   * 跨重启保留——任务管理器数据源 §10.1）。
   */
  stat(): MemPoolStat {
    this.drain(); // 先顺手重删：pendingDeletes 反映 drain 后的队列真相
    const sessions: Record<string, { bytes: number; pages: number }> = {};
    let used = 0;
    for (const [sid, map] of this.pages) {
      const bytes = this.sessionBytesOf(sid);
      sessions[sid] = { bytes, pages: map.size };
      used += bytes;
    }
    let sharedBytes = 0;
    for (const seg of this.shared.values()) sharedBytes += seg.bytes;
    used += sharedBytes;
    return {
      usedBytes: used,
      poolLimitBytes: this.poolLimitBytes,
      level: used / this.poolLimitBytes,
      sessions,
      shared: { segments: this.shared.size, bytes: sharedBytes },
      evictions: {
        scratchExpired: this.counters.scratchExpired,
        gcRuns: this.counters.gcRuns,
        orphansReclaimed: this.counters.orphansReclaimed,
      },
      pressureSweeps: this.counters.pressureSweeps,
      pendingDeletes: this.deleteQueue.length,
    };
  }

  /**
   * §9.4 咬合：console job 日志目录 sessions/<sid>/scratch/jobs/（不存在则建）。
   * 两内核互不 import，壳层桥接；非法会话 id 返回 null → console 回退自管目录。
   */
  scratchJobsDir(sessionId: string): string | null {
    if (!isSafeSegment(sessionId)) return null;
    const dir = join(this.sessionsDir, sessionId, 'scratch', 'jobs');
    try {
      this.io.mkdirSync(dir, { recursive: true });
    } catch {
      return null;
    }
    return dir;
  }

  /** 内核诊断计数（加法观测面；落盘健康与补偿队列的机检入口）。 */
  diag(): MemPoolDiag {
    return {
      root: this.rootDir,
      saves: this.saves,
      errors: this.errors,
      corrupt: this.corrupt,
      pendingDeletes: this.deleteQueue.length,
      shareSeq: this.shareSeq,
    };
  }

  // ---------- 内部：校验与定位 ----------

  /** 路径段白名单校验（会话 id / 页名共用）；不合法 → PATH_ESCAPE 错误体。 */
  private checkSegment(value: string, kind: 'sessionId' | 'name'): MemErrorBody | null {
    if (!isSafeSegment(value)) {
      return { error: { code: 'MEM_PATH_ESCAPE', message: `mem: ${kind} 非法（须为单段安全名，拒绝 ../、绝对路径、盘符、NUL 等）`, path: String(value) } };
    }
    return null;
  }

  /** 定位页：会话/页任一缺失 → MEM_NOT_FOUND（写未映射页 = segfault 同族）。 */
  private findPage(sessionId: string, name: string): { sid: string; page: MemPageMeta } | MemErrorBody {
    const sidErr = this.checkSegment(sessionId, 'sessionId');
    if (sidErr) return sidErr;
    const nameErr = this.checkSegment(name, 'name');
    if (nameErr) return nameErr;
    const page = this.pages.get(sessionId)?.get(name);
    if (!page) return notFoundBody(`mem: 页不存在（会话 ${sessionId} 的 ${name}）`);
    return { sid: sessionId, page };
  }

  private ensureSession(sessionId: string): Map<string, MemPageMeta> {
    let map = this.pages.get(sessionId);
    if (!map) {
      map = new Map<string, MemPageMeta>();
      this.pages.set(sessionId, map);
    }
    return map;
  }

  private ensureSessionDirs(sessionId: string): { sessDir: string; scratchDir: string; pagesDir: string } {
    const sessDir = join(this.sessionsDir, sessionId);
    const scratchDir = join(sessDir, 'scratch');
    const pagesDir = join(sessDir, 'pages');
    this.io.mkdirSync(scratchDir, { recursive: true }); // recursive 顺带建 pages 的父目录
    this.io.mkdirSync(pagesDir, { recursive: true });
    return { sessDir, scratchDir, pagesDir };
  }

  private sessionBytesOf(sid: string): number {
    let total = 0;
    const map = this.pages.get(sid);
    if (map) for (const p of map.values()) total += p.bytes;
    return total;
  }

  private usedBytes(): number {
    let total = 0;
    for (const sid of this.pages.keys()) total += this.sessionBytesOf(sid);
    for (const seg of this.shared.values()) total += seg.bytes;
    return total;
  }

  // ---------- 内部：配额与驱逐 ----------

  /** §9.3-1 配额（cgroup memory limit）：超出才拒，恰等额放行。 */
  private quotaCheck(sid: string, nextBytes: number, prevBytes: number): MemErrorBody | null {
    const delta = nextBytes - prevBytes;
    if (delta <= 0) return null; // 缩小/持平不占新额度
    const sBytes = this.sessionBytesOf(sid);
    if (sBytes + delta > this.workingSetBytes) {
      return this.oomBody(sid, `mem: 会话配额不足（增量 ${delta}B 后 ${sBytes + delta}B > workingSet ${this.workingSetBytes}B）`);
    }
    if (this.usedBytes() + delta > this.poolLimitBytes) {
      return this.oomBody(sid, `mem: 全局配额不足（增量 ${delta}B 后 ${this.usedBytes() + delta}B > poolLimit ${this.poolLimitBytes}B）`);
    }
    return null;
  }

  private oomBody(sid: string, message: string): MemErrorBody {
    return {
      error: {
        code: 'MEM_OOM',
        message,
        usage: {
          sessionBytes: this.sessionBytesOf(sid),
          workingSetBytes: this.workingSetBytes,
          poolBytes: this.usedBytes(),
          poolLimitBytes: this.poolLimitBytes,
        },
      },
    };
  }

  /** 简化驱逐：水位 > pressureLevel → 只删全池 TTL 过期 scratch（无 swap）。 */
  private sweepIfPressure(): void {
    if (this.usedBytes() <= this.poolLimitBytes * this.pressureLevel) return;
    this.counters.pressureSweeps += 1;
    this.counters.scratchExpired += this.sweepExpiredScratchAll();
  }

  private sweepExpiredScratchAll(): number {
    let n = 0;
    for (const sid of new Set<string>([...this.pages.keys(), ...this.listSessionDirsOnDisk()])) {
      n += this.sweepExpiredScratch(sid);
    }
    return n;
  }

  /** TTL 过期 scratch 清扫（递归含 jobs/ 子目录；按 statSync mtime 对照注入时钟）。 */
  private sweepExpiredScratch(sid: string): number {
    const scratchDir = join(this.sessionsDir, sid, 'scratch');
    if (!this.io.existsSync(scratchDir)) return 0;
    const cutoff = this.nowFn() - this.scratchTtlMs;
    let n = 0;
    for (const f of this.listFilesUnder(scratchDir)) {
      let mtime = 0;
      try {
        mtime = this.io.statSync(f).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < cutoff && this.removePathEBusySafe(f)) n += 1;
    }
    return n;
  }

  // ---------- 内部：EBUSY 补偿队列 ----------

  /** 删除（目录或文件，递归）；EBUSY 家族 → 进补偿队列返回 false，其余按尽力而为。 */
  private removePathEBusySafe(path: string): boolean {
    try {
      this.io.rmSync(path, { recursive: true, force: true });
      return true;
    } catch (e) {
      if (isBusyCode(e)) {
        this.deleteQueue.push(path);
        return false;
      }
      return true; // ENOENT 等非占用失败 = 已达目的，尽力而为不外抛
    }
  }

  /** 补偿队列顺手重删（每次 syscall 入口调用；成功出队，仍占用保留）。 */
  private drain(): void {
    if (this.deleteQueue.length === 0) return;
    for (let i = this.deleteQueue.length - 1; i >= 0; i--) {
      const path = this.deleteQueue[i] as string;
      try {
        this.io.rmSync(path, { recursive: true, force: true });
        this.deleteQueue.splice(i, 1);
      } catch (e) {
        if (!isBusyCode(e)) this.deleteQueue.splice(i, 1); // 已消失等非占用错误 → 出队
      }
    }
  }

  // ---------- 内部：磁盘扫描 ----------

  /** 递归列目录下全部文件（io 面实现，fake fs 同构可用）。 */
  private listFilesUnder(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
      let entries: string[];
      try {
        entries = this.io.readdirSync(d);
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(d, e);
        let isDir = false;
        try {
          isDir = this.io.statSync(p).isDirectory();
        } catch {
          continue;
        }
        if (isDir) walk(p);
        else out.push(p);
      }
    };
    walk(dir);
    return out;
  }

  /** 磁盘上的会话目录清单（孤儿双对照的「磁盘路」信号源）。 */
  private listSessionDirsOnDisk(): string[] {
    let entries: string[];
    try {
      entries = this.io.readdirSync(this.sessionsDir);
    } catch {
      return [];
    }
    const dirs: string[] = [];
    for (const e of entries) {
      try {
        if (this.io.statSync(join(this.sessionsDir, e)).isDirectory()) dirs.push(e);
      } catch {
        continue; // 竞态消失的条目跳过
      }
    }
    return dirs;
  }

  // ---------- 内部：持久化（temp+rename 原子写；损坏空账重开） ----------

  /** meta.json 安全落盘（页表真身；失败计数不抛——「落盘失败不 throw 内存先行」）。 */
  private writeMetaJsonSafe(sessionId: string): void {
    const map = this.pages.get(sessionId);
    if (!map) return; // 会话已整空间清扫，目录不复存在
    const pages: Record<string, { file: string; bytes: number; atime: number; refs: number; evicted: boolean }> = {};
    for (const [name, p] of map) {
      pages[name] = { file: 'pages/' + name, bytes: p.bytes, atime: p.atime, refs: p.refs, evicted: p.evicted };
    }
    const metaPath = join(this.sessionsDir, sessionId, 'meta.json');
    try {
      this.atomicWrite(metaPath, JSON.stringify({ version: 1, pages }));
      this.saves += 1;
    } catch {
      this.errors += 1;
    }
  }

  /** pool.json 台账安全落盘（会话登记 + 共享段 + 驱逐计数 + 生效配额表）。 */
  private persistLedgerSafe(): void {
    try {
      this.atomicWrite(this.poolJsonPath, JSON.stringify(this.buildLedger()));
      this.saves += 1;
    } catch {
      this.errors += 1;
    }
  }

  private atomicWrite(path: string, data: string): void {
    const tmp = path + '.tmp';
    this.io.writeFileSync(tmp, data);
    this.io.renameSync(tmp, path); // 原子换名：读者只见整旧或整新，无半截
  }

  private buildLedger(): PoolLedger {
    const sessions: PoolLedger['sessions'] = {};
    for (const [sid, map] of this.pages) {
      sessions[sid] = { bytes: this.sessionBytesOf(sid), pages: map.size };
    }
    const shared: PoolLedger['shared'] = {};
    for (const [id, seg] of this.shared) {
      shared[id] = { fromSession: seg.fromSession, name: seg.name, bytes: seg.bytes, refs: seg.refs, atime: seg.atime };
    }
    return {
      version: 1,
      quotas: {
        workingSetMB: this.workingSetBytes / MB,
        poolLimitMB: this.poolLimitBytes / MB,
        scratchTtlH: this.scratchTtlMs / 3600e3,
        pressureLevel: this.pressureLevel,
      },
      sessions,
      shared,
      shareSeq: this.shareSeq,
      counters: { ...this.counters },
    };
  }

  /** 启动加载：台账采纳 + 页表重组。磁盘未登记目录故意不并入（保孤儿信号）。 */
  private loadExisting(): void {
    const ledger = this.readLedgerOrNull();
    if (ledger) {
      this.shareSeq = Math.floor(ledger.shareSeq);
      this.counters.scratchExpired = ledger.counters.scratchExpired;
      this.counters.gcRuns = ledger.counters.gcRuns;
      this.counters.orphansReclaimed = ledger.counters.orphansReclaimed;
      this.counters.pressureSweeps = ledger.counters.pressureSweeps;
      for (const [id, seg] of Object.entries(ledger.shared)) {
        if (!SHARE_ID.test(id)) continue;
        const dataPath = join(this.sharedDir, id, 'data.bin');
        if (!this.io.existsSync(dataPath)) continue; // 磁盘缺失 → 弃条目（防御）
        this.shared.set(id, {
          shareId: id,
          fromSession: seg.fromSession,
          name: seg.name,
          bytes: seg.bytes,
          refs: seg.refs,
          atime: seg.atime,
        });
      }
    }
    const sessionEntries = ledger ? Object.entries(ledger.sessions) : [];
    for (const [sid] of sessionEntries) {
      if (!isSafeSegment(sid)) continue; // 野条目防御：非法名不进台账
      this.pages.set(sid, this.readMetaJson(sid)); // 台账有磁盘无 → 空页表登记（孤儿判定留给 reclaimOrphans）
    }
  }

  private readLedgerOrNull(): PoolLedger | null {
    try {
      if (!this.io.existsSync(this.poolJsonPath)) return null;
      const parsed: unknown = JSON.parse(this.io.readFileSync(this.poolJsonPath, 'utf8'));
      if (!isPoolLedgerShape(parsed)) {
        this.corrupt += 1;
        return null;
      }
      return parsed;
    } catch {
      this.corrupt += 1; // 损坏 → 空账重开（绝不 throw 拒启，仿 budget.ts）
      return null;
    }
  }

  /** meta.json 读取重组（path 由 name 重建，root 可搬移）；损坏 → 空页表 + corrupt。 */
  private readMetaJson(sessionId: string): Map<string, MemPageMeta> {
    const map = new Map<string, MemPageMeta>();
    const metaPath = join(this.sessionsDir, sessionId, 'meta.json');
    let parsed: unknown;
    try {
      if (!this.io.existsSync(metaPath)) return map;
      parsed = JSON.parse(this.io.readFileSync(metaPath, 'utf8'));
    } catch {
      this.corrupt += 1;
      return map;
    }
    if (typeof parsed !== 'object' || parsed === null) {
      this.corrupt += 1;
      return map;
    }
    const pagesObj = (parsed as { pages?: unknown }).pages;
    if (typeof pagesObj !== 'object' || pagesObj === null) {
      this.corrupt += 1;
      return map;
    }
    const pagesDir = join(this.sessionsDir, sessionId, 'pages');
    for (const [name, entry] of Object.entries(pagesObj as Record<string, unknown>)) {
      if (!isSafeSegment(name)) continue; // 野条目防御
      const e = entry as { bytes?: unknown; atime?: unknown; refs?: unknown; evicted?: unknown };
      if (typeof e.bytes !== 'number' || !Number.isFinite(e.bytes) || e.bytes < 0) continue;
      if (typeof e.atime !== 'number' || !Number.isFinite(e.atime)) continue;
      if (typeof e.refs !== 'number' || !Number.isFinite(e.refs) || e.refs < 0) continue;
      const path = join(pagesDir, name); // name 已过白名单 → 池内包含天然成立
      map.set(name, { name, path, bytes: e.bytes, atime: e.atime, refs: Math.floor(e.refs), evicted: e.evicted === true });
    }
    return map;
  }
}

// ---------- 模块级小工具 ----------

function notFoundBody(message: string): MemErrorBody {
  return { error: { code: 'MEM_NOT_FOUND', message } };
}

function ebusyBody(message: string, pendingDeletes: number): MemErrorBody {
  return { error: { code: 'MEM_EBUSY', message, pendingDeletes } };
}

function ioErrorBody(path: string, e: unknown): MemIoErrorBody {
  return { error: { code: 'MEM_IO', message: `mem io failed: ${errnoMessage(e)}`, path } };
}

/** maxBytes 校验：非法（负数/非有限）= 程序误用抛 TypeError；缺省 = null 不设上限。 */
function checkCap(maxBytes: number | undefined): number | Error | null {
  if (maxBytes === undefined) return null;
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 0) {
    return new TypeError('mem: maxBytes 必须为非负有限数');
  }
  return Math.floor(maxBytes);
}

/** pool.json 台账形状机检（顶层形状错 = 整体 corrupt；条目级非法由加载侧逐条丢弃）。 */
function isPoolLedgerShape(v: unknown): v is PoolLedger {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o['version'] !== 1) return false;
  const q = o['quotas'] as Record<string, unknown> | undefined;
  if (typeof q !== 'object' || q === null) return false;
  for (const k of ['workingSetMB', 'poolLimitMB', 'scratchTtlH'] as const) {
    const n = q[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return false;
  }
  const pl = q['pressureLevel'];
  if (typeof pl !== 'number' || !Number.isFinite(pl) || pl <= 0 || pl > 1) return false;
  for (const k of ['sessions', 'shared'] as const) {
    if (typeof o[k] !== 'object' || o[k] === null) return false;
  }
  if (typeof o['shareSeq'] !== 'number' || !Number.isFinite(o['shareSeq']) || o['shareSeq'] < 0) return false;
  const c = o['counters'] as Record<string, unknown> | undefined;
  if (typeof c !== 'object' || c === null) return false;
  for (const k of ['scratchExpired', 'gcRuns', 'orphansReclaimed', 'pressureSweeps'] as const) {
    const n = c[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return false;
  }
  return true;
}
