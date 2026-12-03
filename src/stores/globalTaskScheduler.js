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
  /** 可选：解析失败等异常时的日志回调 */
  let logFn = null;

  const running = ref(false);
  let timer = null;
  const CHECK_INTERVAL = 10000; // 与原调度器一致：每 10 秒检查一次

  const log = (message, type = "info") => {
    if (typeof logFn === "function") logFn(message, type);
  };

  /** 由 BatchDailyTasks 注册真正的入队执行函数 */
  const registerTrigger = (fn, logCallback = null) => {
    triggerFn = typeof fn === "function" ? fn : null;
    logFn = typeof logCallback === "function" ? logCallback : null;
  };

  /** 注册提前预约回调（由 BatchDailyTasks 提供，负责请求账号让出） */
  const registerPreempt = (fn) => {
    preemptFn = typeof fn === "function" ? fn : null;
  };

  const unregisterTrigger = () => {
    triggerFn = null;
    preemptFn = null;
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

  /** 一次检查：处理提前预约 + 到点触发 */
  const tick = () => {
    const now = new Date();
    for (const task of loadTasks()) {
      if (!task.enabled) continue;

      // 提前预约：到点前 leadSeconds 秒，请推关让出账号（每分钟一次）
      if (typeof preemptFn === "function" && shouldPreempt(task, now)) {
        const preemptKey = `preempt_${executionKey(task, now)}`;
        if (localStorage.getItem(preemptKey) !== "1") {
          localStorage.setItem(preemptKey, "1");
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
      // 先写去重标记，再触发，避免同一分钟内重复执行
      localStorage.setItem(`lastTaskExecution_${task.id}`, key);
      try {
        triggerFn(task);
      } catch (e) {
        log(
          `全局调度触发任务「${task.name}」失败: ${e?.message || e}`,
          "error",
        );
      }
    }
  };

  const start = () => {
    if (timer) return;
    running.value = true;
    timer = setInterval(tick, CHECK_INTERVAL);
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
    unregisterTrigger,
    shouldRunNow,
    secondsUntilNextRun,
    shouldPreempt,
    executionKey,
    tick,
    start,
    stop,
  };
});
