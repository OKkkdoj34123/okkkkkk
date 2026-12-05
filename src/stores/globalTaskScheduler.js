/**
 * 全局定时任务调度器（最小版本）。
 *
 * 背景：原本 10 秒轮询的调度器长在 BatchDailyTasks.vue 组件里，页面一卸载
 * 定时器就被清掉，导致用户在「主线推关」页时定时任务不会到点触发。
 *
 * 本模块把「到点判断」抽成全局常驻服务：
 *   - timer 在 App 层启动，不随任何页面卸载而停止；
 *   - 真正的「执行回调」由 App 层的 batchTaskRuntime 引擎在启动时注册进来
 *     （它持有 executeScheduledTask 所需的全部依赖）。因此即使直接打开推关页、
 *     从未访问批量日常页，定时任务也能到点执行。
 *   - 保留 localStorage 分钟级去重，与原调度器行为一致。
 */
import { defineStore } from "pinia";
import { ref } from "vue";
import {
  calculateNextExecutionTime,
  matchesCronExpression,
} from "../utils/batch/cronUtils.js";

export const useGlobalTaskScheduler = defineStore("globalTaskScheduler", () => {
  /** BatchDailyTasks 注册的执行回调：接收一个 task 对象 */
  let triggerFn = null;
  /** 提前预约回调：到点前 leadSeconds 秒触发，让推关提前让出账号 */
  let preemptFn = null;
  /** 提前预约被取消时的回调（任务被禁用/删除，推关不该白等） */
  let preemptCancelFn = null;
  /** 可选：解析失败等异常时的日志回调 */
  let logFn = null;

  const running = ref(false);
  let timer = null;
  const CHECK_INTERVAL = 10000; // 与原调度器一致：每 10 秒检查一次

  // 跨标签页任务租约：同一任务只允许一个标签页执行。
  // localStorage 是各标签页共享的，写入后稍等再回读确认，避免两个标签页
  // 同时读到「空」而都启动任务。租约在执行期由 batchTaskRuntime 定期续期。
  const TASK_LEASE_PREFIX = "scheduledTaskLease_";
  const TASK_LEASE_TTL_MS = 65 * 60 * 1000;
  const PREEMPT_PREFIX = "preempt_";
  /** 提前预约记录的兜底寿命：与任务租约一致（65 分钟）。
   *  不能设成 10 分钟，否则长任务执行到一半时预约记录被清理，
   *  推关方会误以为任务已结束而提前恢复，造成同账号并发战斗。 */
  const PREEMPT_RECORD_TTL_MS = TASK_LEASE_TTL_MS;
  const preemptRecords = new Map();

  const makeTabId = () => {
    try {
      const existing = sessionStorage.getItem("globalSchedulerTabId");
      if (existing) return existing;
      const id = `sched_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      sessionStorage.setItem("globalSchedulerTabId", id);
      return id;
    } catch {
      return `sched_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    }
  };
  const tabId = makeTabId();
  const leaseKey = (taskId) => `${TASK_LEASE_PREFIX}${taskId}`;

  const readRawLease = (taskId) => {
    try {
      const raw = localStorage.getItem(leaseKey(taskId));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };

  const readTaskLease = (taskId) => {
    const lease = readRawLease(taskId);
    if (!lease || !Number.isFinite(lease.expiresAt)) return null;
    if (Date.now() >= lease.expiresAt) return null;
    return lease;
  };

  const writeTaskLease = (taskId, lease) => {
    try {
      localStorage.setItem(leaseKey(taskId), JSON.stringify(lease));
    } catch {
      // localStorage 不可用时退化为单标签页调度
    }
  };

  const acquireTaskLease = async (taskId, key) => {
    const existing = readTaskLease(taskId);
    if (existing && existing.owner !== tabId) return false;
    if (existing && existing.owner === tabId && existing.key === key) {
      return true;
    }

    const nonce = `${tabId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    writeTaskLease(taskId, {
      owner: tabId,
      nonce,
      key,
      at: Date.now(),
      expiresAt: Date.now() + TASK_LEASE_TTL_MS,
    });
    // 回读确认：若另一标签页在我们写入后抢先覆盖，本次主动让出。
    await new Promise((resolve) => setTimeout(resolve, 80));
    const confirmed = readRawLease(taskId);
    return Boolean(confirmed && confirmed.nonce === nonce);
  };

  const renewTaskLease = (taskId) => {
    const lease = readTaskLease(taskId);
    if (!lease || lease.owner !== tabId) return false;
    writeTaskLease(taskId, {
      ...lease,
      expiresAt: Date.now() + TASK_LEASE_TTL_MS,
    });
    return true;
  };

  const releaseTaskLease = (taskId) => {
    const lease = readRawLease(taskId);
    if (!lease || lease.owner !== tabId) return false;
    try {
      localStorage.removeItem(leaseKey(taskId));
    } catch {
      // ignore
    }
    return true;
  };

  /** 任务是否已被其他标签页占用（用于拦住跨标签页的「立即执行」） */
  const isTaskLeasedByOther = (taskId) => {
    const lease = readTaskLease(taskId);
    return Boolean(lease && lease.owner !== tabId);
  };

  const log = (message, type = "info") => {
    if (typeof logFn === "function") logFn(message, type);
  };

  /** 由 BatchDailyTasks 注册真正的入队执行函数 */
  const registerTrigger = (fn, logCallback = null) => {
    triggerFn = typeof fn === "function" ? fn : null;
    logFn = typeof logCallback === "function" ? logCallback : null;
  };

  /** 注册提前预约回调（由 batchTaskRuntime 提供，负责请求账号让出） */
  const registerPreempt = (fn) => {
    preemptFn = typeof fn === "function" ? fn : null;
  };

  /** 注册提前预约取消回调，清理已发出但任务没跑成的握手 */
  const registerPreemptCancel = (fn) => {
    preemptCancelFn = typeof fn === "function" ? fn : null;
  };

  const unregisterTrigger = () => {
    triggerFn = null;
    preemptFn = null;
    preemptCancelFn = null;
    logFn = null;
  };

  /**
   * 计算任务距离下次执行还有多少秒（纯函数，便于单测）。
   * @returns {number|null} 秒数；无法解析时返回 null
   */
  const secondsUntilNextRun = (task, now = new Date()) => {
    if (!task || !task.enabled) return null;
    let next = null;
    if (task.runType === "daily") {
      if (typeof task.runTime !== "string") return null;
      const [h, m] = task.runTime.split(":").map(Number);
      if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
      next = new Date(now);
      next.setHours(h, m, 0, 0);
      if (next <= now) next.setDate(next.getDate() + 1);
    } else if (task.runType === "cron") {
      try {
        next = calculateNextExecutionTime(task);
      } catch {
        return null;
      }
      if (!next) return null;
    }
    if (!next) return null;
    return (next.getTime() - now.getTime()) / 1000;
  };

  /**
   * 判断是否进入提前预约窗口：剩余秒数在 (0, leadSeconds] 之间。
   */
  const shouldPreempt = (task, now = new Date()) => {
    const lead = Number(task?.leadSeconds) || 0;
    if (lead <= 0) return false;
    const remain = secondsUntilNextRun(task, now);
    return remain !== null && remain > 0 && remain <= lead;
  };

  /**
   * 判断某个任务此刻是否应触发（纯函数，便于单测）。
   * @param {object} task 定时任务配置
   * @param {Date} now 当前时间
   * @returns {boolean} 该任务此刻是否应触发
   */
  const shouldRunNow = (task, now = new Date()) => {
    if (!task || !task.enabled) return false;
    if (task.runType === "daily") {
      const nowTime = now.toLocaleTimeString("zh-CN", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      });
      return nowTime === task.runTime;
    }
    if (task.runType === "cron") {
      try {
        return matchesCronExpression(task.cronExpression, now);
      } catch {
        return false;
      }
    }
    return false;
  };

  /** 分钟级去重 key（含年月，避免跨月同日同时刻误判为已执行） */
  const executionKey = (task, now = new Date()) =>
    `${task.id}_${now.getFullYear()}_${now.getMonth() + 1}_${now.getDate()}_${now.getHours()}_${now.getMinutes()}`;

  /** 读取 localStorage 中的定时任务列表 */
  const loadTasks = () => {
    try {
      const raw = localStorage.getItem("scheduledTasks");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  /** 取消一个提前预约记录（任务被禁用/删除或记录过期） */
  const cancelPreempt = (key, record) => {
    preemptRecords.delete(key);
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
    if (!record || typeof preemptCancelFn !== "function") return;
    try {
      preemptCancelFn(record);
    } catch (e) {
      log(`取消提前预约失败: ${e?.message || e}`, "error");
    }
  };

  /**
   * 任务正常执行完毕后清理预约记录。
   * 注意不能走 cancelPreempt：那会调用取消回调去撤 REQUESTED 握手，
   * 而任务刚跑完时握手的 released 状态应保留给推关方做恢复信号。
   */
  const clearPreemptRecords = (taskId) => {
    for (const [key, record] of [...preemptRecords]) {
      if (record?.taskId !== taskId) continue;
      preemptRecords.delete(key);
      try {
        localStorage.removeItem(key);
      } catch {
        // ignore
      }
    }
  };

  /** 一次检查：处理提前预约 + 到点触发 */
  const tick = async () => {
    const now = new Date();
    const tasks = loadTasks();
    const enabledTaskIds = new Set(
      tasks.filter((task) => task.enabled).map((task) => task.id),
    );

    for (const task of tasks) {
      if (!task.enabled) continue;

      // 提前预约：到点前 leadSeconds 秒，请推关让出账号（每分钟一次）
      if (typeof preemptFn === "function" && shouldPreempt(task, now)) {
        const key = `${PREEMPT_PREFIX}${executionKey(task, now)}`;
        if (!localStorage.getItem(key)) {
          const record = {
            taskId: task.id,
            taskName: task.name,
            selectedTokens: task.selectedTokens || [],
            at: Date.now(),
          };
          localStorage.setItem(key, JSON.stringify(record));
          preemptRecords.set(key, record);
          try {
            preemptFn(task);
          } catch (e) {
            log(
              `提前预约任务「${task.name}」失败: ${e?.message || e}`,
              "error",
            );
          }
        }
      }

      // 到点触发
      if (typeof triggerFn !== "function") continue;
      if (!shouldRunNow(task, now)) continue;
      const key = executionKey(task, now);
      const last = localStorage.getItem(`lastTaskExecution_${task.id}`);
      if (last === key) continue;

      // 跨标签页租约：先确认没有别的标签页正在跑同一任务
      const leaseAcquired = await acquireTaskLease(task.id, key);
      if (!leaseAcquired) {
        log(`任务「${task.name}」已在其他标签页执行，本页跳过`, "info");
        continue;
      }

      // 先写去重标记，再触发，避免同一分钟内重复执行
      localStorage.setItem(`lastTaskExecution_${task.id}`, key);
      try {
        const result = await triggerFn(task, { ownsLease: true });
        // 入队失败（例如任务已在队列中）时立即归还租约；
        // 成功入队则由 batchTaskRuntime 在执行结束后释放。
        if (result && result.enqueued === false) {
          releaseTaskLease(task.id);
          // 没有真正入队就别占住本分钟的去重标记，否则下一轮检查会漏跑
          localStorage.removeItem(`lastTaskExecution_${task.id}`);
        }
      } catch (e) {
        releaseTaskLease(task.id);
        localStorage.removeItem(`lastTaskExecution_${task.id}`);
        log(
          `全局调度触发任务「${task.name}」失败: ${e?.message || e}`,
          "error",
        );
      }
    }

    // 只在任务被禁用/删除或记录过期时撤销预约。
    // 不能因为「当前不在提前预约窗口」就撤销：任务到点后窗口自然关闭，
    // 但此时任务可能才刚开始执行，撤销会让推关提前恢复并与任务并发。
    for (const [key, record] of [...preemptRecords]) {
      const stillEnabled = enabledTaskIds.has(record.taskId);
      const expired = Date.now() - (record.at || 0) > PREEMPT_RECORD_TTL_MS;
      if (!stillEnabled || expired) cancelPreempt(key, record);
    }
  };

  const start = () => {
    if (timer) return;
    running.value = true;
    timer = setInterval(() => {
      Promise.resolve(tick()).catch((e) =>
        log(`调度检查异常: ${e?.message || e}`, "error"),
      );
    }, CHECK_INTERVAL);
  };

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
    running.value = false;
  };

  return {
    running,
    registerTrigger,
    registerPreempt,
    registerPreemptCancel,
    unregisterTrigger,
    acquireTaskLease,
    renewTaskLease,
    releaseTaskLease,
    isTaskLeasedByOther,
    clearPreemptRecords,
    shouldRunNow,
    secondsUntilNextRun,
    shouldPreempt,
    executionKey,
    tick,
    start,
    stop,
  };
});
