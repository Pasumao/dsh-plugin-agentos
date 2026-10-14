/**
 * mem/types.ts — P6 内存模块契约面（设计书 §9，工作区即 RAM）。
 *
 * 本文件是**架构师冻结契约**：pool.ts 按此实现 MemPool（2026-10-13 勘误横幅：
 * P6 批次 2026-10-11 丢失，自 v0.7.0 起按本契约重建）。
 *
 * 存储层次（§9 头）：
 *   寄存器 ≈ LLM 上下文（最小最快最贵）｜内存 ≈ .agent-mem/（快、易失、有配额）
 *   ｜磁盘 ≈ 工作区正式文件（持久，需显式 msync = mem_persist）｜磁带 ≈ git/归档
 *
 * 条款 ↔ 契约对照（DESIGN §9）：
 *   §9.1 布局            sessions/<sid>/{scratch,pages,meta.json} + shared/<shareId>/
 *                        + pool.json（swap/ 与 checkpoints/ P9 前不建——简化驱逐无 swap）
 *   §9.2 syscall 面      alloc/read/write/free/persist/share/releaseShare/retainShare/
 *                        readShare/gc/stat/gcSession/reclaimOrphans/scratchJobsDir
 *   §9.3-1 配额          workingSetMB 512 / poolLimitMB 4096；超限 MEM_OOM（结构化
 *                        错误，与 BACKPRESSURE/QUEUE_TIMEOUT 同族，附用量）
 *   §9.3-3 生命周期 GC   gcSession 整空间清扫（挂点 workspace/session-stop 留壳层）；
 *                        shared 页 refcount 到 0 回收
 *   §9.3-7 孤儿回收      reclaimOrphans = pool.json 台账 ∪ 磁盘扫描双对照（防
 *                        mkdir 后台账 flush 前崩溃窗口）；存活清单由壳层注入
 *   §9.3 简化驱逐        水位 >90% 只删 TTL 过期 scratch（无 swap；两级驱逐/COW/
 *                        slab/公平驱逐 P9，不建）
 *   §9.4 咬合            scratchJobsDir(sessionId) 供 console jobsDirOf 接线
 *                        （两内核互不 import，壳层桥接）；mem_persist 的 dsh-fs
 *                        闸门留壳层（内核只做池内路径逃逸拒绝 + destPath 基本检查）
 *   §9.4 安全            `.agent-mem` 根路径白名单校验防路径逃逸（E12-⑥ `../` 被拒）；
 *                        清理逻辑绝不触及根外
 *
 * 实施分期注记（§9.3 头）：P6 首版只做 1 配额 + 3 生命周期 GC + 7 孤儿回收 +
 * 简化驱逐；swap 压缩（zstd 与零依赖矛盾）P9 再议。
 *
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */

/** mem_alloc 的一页（具名页：显式 alloc 的对象，带元数据）。 */
export interface MemPageMeta {
  /** 页名（会话内唯一）。 */
  name: string;
  /** 池内绝对路径（pages/ 下）。 */
  path: string;
  /** 字节大小。 */
  bytes: number;
  /** 最近访问时刻（注入时钟口径；LRU 数据源，P9 完整两级驱逐用）。 */
  atime: number;
  /** 引用计数（free 减到 0 真删）。 */
  refs: number;
  /** 是否已换出（P9 恒 false——无 swap）。 */
  evicted: boolean;
}

/** §9.2 mem_stat 的全局水位视图（pool.json 同源——任务管理器数据源 §10.1）。 */
export interface MemPoolStat {
  /** 全池已用字节（sessions + shared 合计）。 */
  usedBytes: number;
  poolLimitBytes: number;
  /** 水位 0–1（usedBytes / poolLimitBytes）。 */
  level: number;
  /** 各会话用量（字节）。 */
  sessions: Record<string, { bytes: number; pages: number }>;
  /** 共享段数与字节。 */
  shared: { segments: number; bytes: number };
  /** 驱逐历史（简化驱逐只记 scratch TTL 清理）。 */
  evictions: { scratchExpired: number; gcRuns: number; orphansReclaimed: number };
  /** 简化驱逐触发次数（水位 >90% 清扫过期 scratch）。 */
  pressureSweeps: number;
  /** 补偿删除队列深度（EBUSY：Windows 文件占用时延迟重删）。 */
  pendingDeletes: number;
}

/** MemPool 构造选项（io/now 全注入——单测零真实时钟、fake fs 或真实 tmpdir 双路）。 */
export interface MemPoolOptions {
  /** 池根目录（`<workspace>/.agent-mem/`；壳层按会话 cwd 解析后传入）。 */
  root: string;
  /** §9.3-1 每会话配额 MB（缺省 512）。 */
  workingSetMB?: number;
  /** §9.3-1 全局配额 MB（缺省 4096）。 */
  poolLimitMB?: number;
  /** scratch TTL 小时（缺省 24）。 */
  scratchTtlH?: number;
  /** 简化驱逐水位阈值（缺省 0.9 = §9.3「>90%」）。 */
  pressureLevel?: number;
  /** 注入时钟（缺省 Date.now）。 */
  now?: () => number;
  /**
   * fs seam（缺省 node:fs 真实现）。接口取实现实际使用的最小面（mkdirSync/
   * writeFileSync/readFileSync/renameSync/rmSync/existsSync/statSync/readdirSync），
   * fake fs 以内存 Map 实现同面即可；EBUSY 以 throw { code: 'EBUSY' } 注入。
   */
  io?: MemIo;
  /**
   * 存活会话清单 seam（reclaimOrphans 用；缺省 () => []——即全收孤儿，standalone
   * 语义；壳层注入 ctx.agents/sessionQuery 对照）。
   */
  aliveSessions?: () => ReadonlySet<string>;
}

/** fs 最小面（node:fs 同名函数结构化子集，可 fake）。 */
export interface MemIo {
  mkdirSync(path: string, opts: { recursive: true }): void;
  writeFileSync(path: string, data: string | Buffer): void;
  readFileSync(path: string, encoding: 'utf8'): string;
  readFileSync(path: string): Buffer;
  appendFileSync(path: string, data: string | Buffer): void;
  renameSync(from: string, to: string): void;
  rmSync(path: string, opts: { recursive: true; force?: true }): void;
  existsSync(path: string): boolean;
  statSync(path: string): { size: number; mtimeMs: number; isDirectory(): boolean };
  readdirSync(path: string): string[];
}

/** mem 结构化错误（MEM_OOM 与网关 BACKPRESSURE 同族：{error:{code,message,...}}）。 */
export interface MemErrorBody {
  error: {
    code: 'MEM_OOM' | 'MEM_NOT_FOUND' | 'MEM_NAME_TAKEN' | 'MEM_PATH_ESCAPE' | 'MEM_EBUSY';
    message: string;
    /** MEM_OOM 附用量（§9.3-1）。 */
    usage?: { sessionBytes: number; workingSetBytes: number; poolBytes: number; poolLimitBytes: number };
    /** MEM_PATH_ESCAPE 附被拒路径。 */
    path?: string;
    /** MEM_EBUSY 附补偿队列长度。 */
    pendingDeletes?: number;
  };
}
