/**
 * taskmgr/publisher.ts — 任务快照发布器（聚合 + 差量 + 订阅分发组合面，§10.2）。
 *
 * 条款 ↔ 契约对照（DESIGN §10.1/§10.2「刷新」）：
 *   组合面      refresh() = 拉 sources → aggregateSnapshot → DeltaEngine.push →
 *               有变化才广播（零流量纪律）；返回本帧（无变化 null）。
 *   心跳兜底    **本层不设任何定时器**：壳层持 1s 循环调 tick()（无订阅者降频 5s
 *               ——subscriberCount 提供）；壳层停循环即零开销（§10.2「面板关闭
 *               零开销」的 host 侧对应面）。
 *   订阅面      subscribe(fn) → disposer；SSE 连接各占一条订阅（route.ts）。
 *   全量面      snapshot() = 新连接全量：**新鲜聚合**（不复用旧帧——消灭「取帧与
 *               订阅之间漏帧」竞态；多余 seq 号只跳号不回退）；wireFrame() =
 *               最近一次广播帧（观测面）。
 *   seq         单调递增：refresh 仅在实际发帧时消耗号；snapshot 每次消耗一号
 *               （跳号允许，回退禁止）。reset() 只清差量基线 → 下次 refresh
 *               重发全量（SSE 重连口径）。
 *   红灯        内部可注入 RedLightBoard（缺省自建）；refresh 时取 list(t) 进
 *               聚合，壳层判据侧直接 mark/call 该板。
 *
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */
import type { RedEntry, TaskSnapshot, TaskSources, TaskWireFrame } from './types.js';
import { aggregateSnapshot } from './aggregate.js';
import { DeltaEngine } from './delta.js';
import { RedLightBoard } from './redlight.js';

/** 发布器选项（sources 必给；红灯板/时钟可注入——单测确定性）。 */
export interface TaskPublisherOptions {
  /** 六源注入面（壳层组装；单测 stub）。 */
  sources: TaskSources;
  /** 红灯板（缺省自建；壳层判据侧共享同一块板时注入）。 */
  reds?: RedLightBoard;
  /** 注入时钟（缺省 Date.now）。 */
  now?: () => number;
}

/** 订阅回调（收到一帧 wire：全量或差量）。 */
export type TaskFrameListener = (frame: TaskWireFrame) => void;

/**
 * TaskPublisher — 任务管理器 host 侧数据面（壳层 1s 循环驱动 tick/refresh）。
 */
export class TaskPublisher {
  #sources: TaskSources;
  #reds: RedLightBoard;
  #now: () => number;
  #engine = new DeltaEngine();
  #subscribers = new Set<TaskFrameListener>();
  #nextSeq = 1;
  #lastFrame: TaskWireFrame | null = null;
  /** AG-23：refresh 重入护栏——冷缓存首秒 sources >1s 时每 tick 叠一个新刷新
   * （listSessions 全语料 + 标题折叠并发风暴）；在刷期间后续 tick 直接跳过。 */
  #refreshing = false;

  constructor(options: TaskPublisherOptions) {
    this.#sources = options.sources;
    this.#reds = options.reds ?? new RedLightBoard(options.now ? { now: options.now } : {});
    this.#now = options.now ?? Date.now;
  }

  /** 共享红灯板（壳层判据侧 mark 用；refresh 自动并入快照）。 */
  get redBoard(): RedLightBoard {
    return this.#reds;
  }

  /**
   * 拉源 → 聚合 → 差量；有变化才广播。返回本帧；零变化或**已在刷中**返回 null。
   * 任一 source 抛错按空值兜底（聚合层 catch——网关/池未起不炸刷新循环）。
   * AG-23：seq 发帧时现取（await 聚合窗口内 snapshot() 可能消耗号码——旧实现
   * 「先捕获后回写 seq+1」会造成 seq 重复/回退，SSE 客户端按 (ts,seq) 去重丢帧）。
   */
  async refresh(): Promise<TaskWireFrame | null> {
    if (this.#refreshing) return null;
    this.#refreshing = true;
    try {
      const reds: RedEntry[] = this.#reds.list(this.#now());
      const snapshot = await aggregateSnapshot(this.#sources, reds, { seq: this.#nextSeq, now: this.#now });
      snapshot.seq = this.#nextSeq++; // 发帧时现取（重戳 await 窗口内的漂移）
      const result = this.#engine.push(snapshot);
      if (!result.changed) {
        this.#nextSeq--; // 未发帧不消耗号（保持「仅发帧消耗」口径；此段无 await 无竞争）
        return null;
      }
      this.#lastFrame = result.frame;
      for (const fn of [...this.#subscribers]) {
        try {
          fn(result.frame);
        } catch {
          // 订阅者异常不反噬发布面（慢/坏消费者自生自灭，route 侧 res 关闭退订）
        }
      }
      return result.frame;
    } finally {
      this.#refreshing = false;
    }
  }

  /** 壳层心跳入口（1s 循环调用；语义同 refresh——预留降频判定挂点）。 */
  async tick(): Promise<TaskWireFrame | null> {
    return this.refresh();
  }

  /** 新连接全量：新鲜聚合 + 独占 seq（不广播、不动差量基线）。 */
  async snapshot(): Promise<TaskSnapshot> {
    const seq = this.#nextSeq++;
    const reds = this.#reds.list(this.#now());
    return aggregateSnapshot(this.#sources, reds, { seq, now: this.#now });
  }

  /** 订阅帧流（订阅即收不到历史——新连接先取 snapshot 再订阅，route 负责）。 */
  subscribe(fn: TaskFrameListener): () => void {
    this.#subscribers.add(fn);
    return () => {
      this.#subscribers.delete(fn);
    };
  }

  /** 活跃订阅数（壳层降频依据：0 → 5s 慢循环）。 */
  subscriberCount(): number {
    return this.#subscribers.size;
  }

  /** 最近一次广播帧（全量或差量；未 refresh 过为 null）。 */
  wireFrame(): TaskWireFrame | null {
    return this.#lastFrame;
  }

  /** 清差量基线：下次 refresh 重发全量（SSE 重连兜底用；seq 不回退）。 */
  reset(): void {
    this.#engine.reset();
  }
}
