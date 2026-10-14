/**
 * taskmgr/delta.ts — 差量引擎（设计书 §10.2「快照 + 差量两帧型；无变化零流量」）。
 *
 * 条款 ↔ 契约对照（DESIGN §10.2 刷新）：
 *   首帧        push 的第一帧（构造后 / reset 后）恒原样返回全量快照（changed）——
 *               新连接必须有基线。
 *   行 diff     按 key 建模，值比较用 JSON.stringify（wire 行全字段等值即无变化，
 *               免手写字段表）；新增/变更 → upsert，消失 → remove。
 *   红灯 diff   以 key+reason 为条目身份：新增/变更 → reds，消失 → redsClear
 *               （输出行键、去重——RedLightBoard 同键单灯，正常恰为行键粒度）。
 *   零流量      行/红灯/totals 全无变化 → { changed:false }，publisher 不广播、
 *               不烧 seq。
 *   seq         引擎不造号：透传 push 进来快照的 seq（单调由 publisher 保证，
 *               reset 不回退 seq）。
 *   reset()     清差量基线 → 下一 push 重新发全量（SSE 重连 / publisher.reset）。
 *
 * 零依赖纪律：仅 node: 内置类型；不 import 内核其他模块。
 */
import type { RedEntry, TaskDelta, TaskRow, TaskSnapshot, TaskWireFrame } from './types.js';

/** push 结果：frame=本帧（全量快照或差量），changed=false 表示零变化（勿广播）。 */
export interface DeltaPushResult {
  frame: TaskWireFrame;
  changed: boolean;
}

/** 红灯条目身份（key+reason；redlight 同键单灯，正常每键恰一条）。 */
function redId(e: RedEntry): string {
  return `${e.key}\u0000${e.reason}`;
}

/** 行值指纹（JSON.stringify 全字段等值比较——wire 冻结面下够用且免维护字段表）。 */
function rowFingerprint(row: TaskRow): string {
  return JSON.stringify(row);
}

/**
 * DeltaEngine — 快照流 → 全量/差量帧状态机（持基线，无定时器无订阅面）。
 * 广播、seq、订阅分发表归 publisher；本层只回答「这帧发不发、发什么」。
 */
export class DeltaEngine {
  #last: TaskSnapshot | null = null;

  /**
   * 推入一帧快照：首帧（无基线）原样全量返回；否则与基线 diff 出差量，
   * 全无变化返回 changed:false（基线保持不动）。
   */
  push(snapshot: TaskSnapshot): DeltaPushResult {
    const last = this.#last;
    if (!last) {
      this.#last = snapshot;
      return { frame: snapshot, changed: true };
    }

    // ---- 行 diff（key 建模 + JSON 值比较） ----
    const lastRows = new Map<string, string>();
    for (const row of last.rows) lastRows.set(row.key, rowFingerprint(row));
    const nextRows = new Map<string, TaskRow>();
    for (const row of snapshot.rows) nextRows.set(row.key, row);
    const upsert: TaskRow[] = [];
    for (const row of snapshot.rows) {
      const prev = lastRows.get(row.key);
      if (prev === undefined || prev !== rowFingerprint(row)) upsert.push(row);
    }
    const remove: string[] = [];
    for (const key of lastRows.keys()) {
      if (!nextRows.has(key)) remove.push(key);
    }

    // ---- 红灯 diff（key+reason 身份；消失输出行键去重） ----
    const lastReds = new Map<string, RedEntry>();
    for (const e of last.reds) lastReds.set(redId(e), e);
    const nextReds = new Map<string, RedEntry>();
    for (const e of snapshot.reds) nextReds.set(redId(e), e);
    const reds: RedEntry[] = [];
    for (const e of snapshot.reds) {
      const prev = lastReds.get(redId(e));
      if (!prev || JSON.stringify(prev) !== JSON.stringify(e)) reds.push(e);
    }
    const redsClear: string[] = [];
    for (const e of last.reds) {
      if (!nextReds.has(redId(e)) && !redsClear.includes(e.key)) redsClear.push(e.key);
    }

    // ---- totals diff（池合计可单独变化：upstreams 集合增减而 identities 未动） ----
    const totalsChanged = JSON.stringify(last.totals) !== JSON.stringify(snapshot.totals);
    const changed = upsert.length > 0 || remove.length > 0 || reds.length > 0 || redsClear.length > 0 || totalsChanged;
    if (!changed) {
      return { frame: snapshot, changed: false };
    }

    const delta: TaskDelta = {
      seq: snapshot.seq,
      ts: snapshot.ts,
      full: false,
      upsert,
      remove,
      reds,
      redsClear,
      totals: snapshot.totals,
    };
    this.#last = snapshot;
    return { frame: delta, changed: true };
  }

  /** 清差量基线（seq 不动）——下一 push 重发全量。 */
  reset(): void {
    this.#last = null;
  }

  /** 是否已有差量基线（观测面：publisher 判断 wireFrame 是否可用）。 */
  hasBaseline(): boolean {
    return this.#last !== null;
  }
}
