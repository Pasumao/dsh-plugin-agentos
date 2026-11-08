/**
 * timer.ts — 计时小工具（跨模块共用）。零依赖。
 */

/** 普通睡眠：setTimeout 持事件循环引用直到触发（排水轮询等必须如期触发的场景用）。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms))
}

/**
 * unref 睡眠：进程活着照常触发、不阻进程退出。兜底 race（准入超时 / watchdog）
 * 的落败方、重试退避窗等「结果已被丢弃/不该拖住退出」的场景专用；语义与 sleep
 * 相同，仅定时器不持有事件循环引用。
 */
export function sleepUnref(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })
}
