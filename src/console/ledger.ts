/**
 * ledger.ts — C8 常驻壳 PID 台账与跨 boot 孤儿收割（设计书 §8.2 F9，模块 C8）
 *
 * 设计条款 ↔ 本模块对照（DESIGN.md §8.2 / console/types.ts 头注）：
 *   F9 孤儿收割  dsh 崩溃/被杀时没有销毁事件，常驻 shell 直接变僵尸——持久壳
 *                spawn 即登记 PID 台账（shells.json），插件/网关启动时扫台账
 *                收割（与 §9.3-7 孤儿页回收同一机制，模块 C8）。
 *   bootId 陈旧  启动时生成新 bootId；台账条目带注册时的 bootId 戳，bootId ≠
 *                当前 = 上个 boot 的壳。
 *   收割判据    跨 boot **一律收割**（崩溃恢复后旧壳父进程必已亡）：probe 探活
 *                只为区分「补刀」与「已亡」两个计数，不改变收割决定；本 boot
 *                条目一律保留。pid 复用风险由 bootId 判定吸收（复用者注册时
 *                会带新 bootId 覆盖同 pid 条目）。
 *   损坏防线    台账损坏 → 空账重开（corrupt 计数），绝不 throw 拒启；
 *                temp+rename 同步原子写（Windows 安全——半截文件只出现在
 *                .tmp，rename 要么整新要么整旧，同 budget.ts 先例）。
 *   落盘纪律    register/unregister/reclaim/clear 后同步落盘（无定时器纪律）；
 *                落盘失败计数不抛（register 在 spawn 热路径上）。
 *
 * 零运行时依赖：仅 node:fs / node:path（node: 内置）；io/probe/kill 可注入
 * （单测零真实进程）。host 经 types.ts 的 ConsoleLedgerLike 结构面消费本类，
 * 两模块互不 import（壳层装配）。
 */
import { existsSync as fsExistsSync, readFileSync as fsReadFileSync, writeFileSync as fsWriteFileSync, renameSync as fsRenameSync, mkdirSync as fsMkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------- 类型 ----------

/** 单条常驻壳台账条目（pid 为键；bootId 为注册时刻的 boot 戳）。 */
export interface ShellLedgerEntry {
  pid: number;
  sessionId: string;
  consoleName: string;
  /** 注册时刻（注入时钟口径）。 */
  startedAt: number;
  bootId: string;
}

/** 落盘 io 注入面（缺省 node:fs 同步 API；temp+rename 由本模块编排）。 */
export interface ShellLedgerIo {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string): void;
  renameSync(oldPath: string, newPath: string): void;
  mkdirSync(path: string, opts: { recursive: true }): void;
}

/** 构造参数（path 缺省 = 纯内存模式，不落盘——host 单测注入 fake ledger 时用不到本类）。 */
export interface ShellLedgerOptions {
  /** 台账文件路径（shells.json）；缺省/空串 = 纯内存。 */
  path?: string;
  /** 本 boot 的 bootId；缺省按时钟+随机生成。 */
  bootId?: string;
  /** 注入时钟（缺省 Date.now）。 */
  now?: () => number;
  /** 注入随机（bootId 组分；缺省 Math.random）。 */
  random?: () => number;
  /** 落盘 io 注入（缺省 node:fs 同步 API）。 */
  io?: ShellLedgerIo;
  /** 探活注入（缺省 process.kill(pid, 0)）。 */
  probe?: (pid: number) => boolean;
  /** 收割注入（缺省 process.kill(pid, 'SIGKILL')；Windows 下 Node 映射为强杀）。 */
  kill?: (pid: number) => void;
}

/** reclaimOrphans 报告：scanned 扫描数 / reaped 补刀数 / deadAlready 已亡数 / kept 本 boot 保留数。 */
export interface ShellReclaimReport {
  scanned: number;
  reaped: number;
  deadAlready: number;
  kept: number;
}

/** 全量观测快照（stats()）。 */
export interface ShellLedgerStats {
  count: number;
  bootId: string;
  loads: number;
  saves: number;
  errors: number;
  corrupt: number;
  /** 跨 boot 收割击杀累计数（进程生命周期）。 */
  killedTotal: number;
}

/** 落盘台账形状（version 1 + shells 数组；逐条 shape 机检后才采纳）。 */
interface PersistShape {
  version: 1;
  shells: ShellLedgerEntry[];
}

// ---------- 小工具 ----------

/** 探活缺省实现：kill(pid, 0) 只查存在性不发信号；权限错误（EPERM）也算存活。 */
export function isAlivePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'EPERM') return true;
    return false;
  }
}

/** bootId 生成：boot-<时36>-<随机36>（时 + 随机双组分，跨进程碰撞可忽略）。 */
function randomBootId(now: () => number, rand: () => number): string {
  return 'boot-' + now().toString(36) + '-' + Math.floor(rand() * 2 ** 48).toString(36);
}

const defaultLedgerIo: ShellLedgerIo = {
  existsSync: (p) => fsExistsSync(p),
  readFileSync: (p, enc) => fsReadFileSync(p, enc),
  writeFileSync: (p, data) => fsWriteFileSync(p, data),
  renameSync: (o, n) => fsRenameSync(o, n),
  mkdirSync: (p, opts) => fsMkdirSync(p, opts),
};

/**
 * ShellLedger — 常驻壳 PID 台账（C8，§8.2 F9 字面规格）。
 *
 * 调用方协议（host.ts）：spawn 成功即 register；壳退出/被杀/回收 unregister；
 * boot 时 reclaimOrphans()；dispose 排水 clear()。
 */
export class ShellLedger {
  /** 本 boot 的 bootId（注册条目自动打此戳；跨 boot 判定基准）。 */
  readonly bootId: string;

  private readonly pathOpt: string | null;
  private readonly nowFn: () => number;
  private readonly randFn: () => number;
  private readonly io: ShellLedgerIo;
  private readonly probeFn: (pid: number) => boolean;
  private readonly killFn: (pid: number) => void;
  private readonly shells = new Map<number, ShellLedgerEntry>();
  private readonly counters = { loads: 0, saves: 0, errors: 0, corrupt: 0, killedTotal: 0 };
  private dirEnsured = false;

  constructor(opts: ShellLedgerOptions = {}) {
    this.nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    this.randFn = typeof opts.random === 'function' ? opts.random : Math.random;
    this.bootId = typeof opts.bootId === 'string' && opts.bootId !== '' ? opts.bootId : randomBootId(this.nowFn, this.randFn);
    this.io = opts.io ?? defaultLedgerIo;
    this.probeFn = typeof opts.probe === 'function' ? opts.probe : isAlivePid;
    this.killFn =
      typeof opts.kill === 'function'
        ? opts.kill
        : (pid: number): void => {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // 已亡：计数照走 reaped 之外不另立口径（探活与击杀间存在窗口，幂等无害）
            }
          };
    this.pathOpt = typeof opts.path === 'string' && opts.path !== '' ? opts.path : null;
    this.loadExisting();
  }

  /** 登记常驻壳（同 pid 覆盖——pid 复用防护：以最新注册的 bootId 戳为准）。 */
  register(entry: { pid: number; sessionId: string; consoleName: string; startedAt: number }): void {
    this.shells.set(entry.pid, { pid: entry.pid, sessionId: entry.sessionId, consoleName: entry.consoleName, startedAt: entry.startedAt, bootId: this.bootId });
    this.persist();
  }

  /** 注销（壳退出/被杀/回收）。无此 pid 静默幂等。 */
  unregister(pid: number): void {
    if (this.shells.delete(pid)) this.persist();
  }

  /**
   * 跨 boot 孤儿收割（§8.2 F9）：bootId ≠ 当前一律收割——probe 只区分
   * 「补刀（reaped）」与「已亡（deadAlready）」，不改变收割决定（崩溃恢复后
   * 旧壳父进程必已亡，宁错杀不养僵尸）；本 boot 条目一律保留。
   * 有移除才落盘；损坏历史已在 loadExisting 清空，此处不会见脏条目。
   */
  reclaimOrphans(): ShellReclaimReport {
    const report: ShellReclaimReport = { scanned: 0, reaped: 0, deadAlready: 0, kept: 0 };
    let changed = false;
    for (const [pid, entry] of [...this.shells.entries()]) {
      report.scanned++;
      if (entry.bootId === this.bootId) {
        report.kept++;
        continue;
      }
      if (this.probeFn(pid)) {
        try {
          this.killFn(pid);
        } catch {
          // 收割失败不阻断扫账（下一步已把条目移出；下次 boot 不再见到它）
        }
        report.reaped++;
        this.counters.killedTotal++;
      } else {
        report.deadAlready++;
      }
      this.shells.delete(pid);
      changed = true;
    }
    if (changed) this.persist();
    return report;
  }

  /** 台账清空（dispose 排水：杀全部壳后调用，落盘空账）。 */
  clear(): void {
    this.shells.clear();
    this.persist();
  }

  /** 条目视图（拷贝，防外泄可变状态）。 */
  entries(): ShellLedgerEntry[] {
    return [...this.shells.values()].map((e) => ({ ...e }));
  }

  /** 全量观测快照。 */
  stats(): ShellLedgerStats {
    return { count: this.shells.size, bootId: this.bootId, ...{ ...this.counters } };
  }

  // ---------- 内部 ----------

  /** 启动加载：损坏/形状错 → 空账重开（corrupt 计数，绝不 throw）。 */
  private loadExisting(): void {
    if (this.pathOpt === null) return;
    this.counters.loads++;
    try {
      if (!this.io.existsSync(this.pathOpt)) return;
      const raw = this.io.readFileSync(this.pathOpt, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPersistShape(parsed)) {
        this.counters.corrupt++;
        return;
      }
      for (const entry of parsed.shells) {
        if (typeof entry.pid === 'number' && Number.isInteger(entry.pid) && entry.pid > 0) {
          this.shells.set(entry.pid, entry);
        }
      }
    } catch {
      this.counters.corrupt++;
    }
  }

  /** 同步原子落盘：temp 写 + rename 换（Windows 安全），失败计数不抛。 */
  private persist(): void {
    const path = this.pathOpt;
    if (path === null) return;
    try {
      if (!this.dirEnsured) {
        this.io.mkdirSync(dirname(path), { recursive: true });
        this.dirEnsured = true;
      }
      const shape: PersistShape = { version: 1, shells: this.entries() };
      const tmp = path + '.tmp';
      this.io.writeFileSync(tmp, JSON.stringify(shape));
      this.io.renameSync(tmp, path); // 原子换名：读者只见整旧或整新，无半截
      this.counters.saves++;
    } catch {
      this.counters.errors++; // 磁盘病不炸 spawn 热路径
    }
  }
}

/** 落盘形状机检（version/shells 数组 + 逐条字段类型；不合格即整体判损坏）。 */
function isPersistShape(v: unknown): v is PersistShape {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (o['version'] !== 1) return false;
  if (!Array.isArray(o['shells'])) return false;
  for (const item of o['shells'] as unknown[]) {
    if (typeof item !== 'object' || item === null) return false;
    const e = item as Record<string, unknown>;
    if (typeof e['pid'] !== 'number') return false;
    if (typeof e['sessionId'] !== 'string' || typeof e['consoleName'] !== 'string') return false;
    if (typeof e['startedAt'] !== 'number' || typeof e['bootId'] !== 'string') return false;
  }
  return true;
}
