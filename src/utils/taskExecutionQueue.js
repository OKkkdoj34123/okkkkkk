/**
 * 页面手动批量任务与后台定时任务共用的串行队列。
 *
 * 之前页面和后台各持一个 ScheduledTaskQueue 实例，用户点「开始执行」时
 * 同账号日常任务可能与到点定时任务并发，互相改写 selectedTokens。
 * 现在两边共用同一个队列实例；队列超时时通过 onAbort 回调通知各自的
 * 停止标记，但必须等任务真正结束后才跑下一项。
 */
import { ScheduledTaskQueue } from "./scheduledTaskQueue.js";

export const sharedTaskQueue = new ScheduledTaskQueue(async (task, context) => {
  const signal = context?.signal;
  const onAbort = () => {
    if (typeof task?.onAbort === "function") task.onAbort(context);
  };
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (typeof task?.run === "function") await task.run(context);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
});

/** 页面设置变化后同步队列的单任务超时上限 */
export const configureSharedTaskQueue = (
  taskTimeoutMinutes,
  queueWaitMinutes = null,
) => {
  const minutes = Math.max(1, Number(taskTimeoutMinutes) || 60);
  sharedTaskQueue.taskTimeoutMs = minutes * 60 * 1000;
  // 排队上限默认取单任务超时的两倍：既不至于让任务无限等待，
  // 也给长任务留出合理排队时间。
  const waitMinutes = Math.max(1, Number(queueWaitMinutes) || minutes * 2);
  sharedTaskQueue.maxQueueWaitMs = waitMinutes * 60 * 1000;
  return sharedTaskQueue.taskTimeoutMs;
};
