/**
 * 全局日志中心。
 *
 * 把三类日志集中到一处，供「战斗推关」和「批量日常」两个页面的日志栏共享：
 *   - push    主线推关
 *   - batch   批量日常（手动执行 / 页面内操作）
 *   - runtime 后台定时任务（batchTaskRuntime，单网页后台执行）
 *
 * 两个页面的日志栏都从这里读取，通过来源按钮切换显示，因此后台定时任务的
 * 日志也能在任意页面看到。
 */
import { defineStore } from "pinia";
import { ref } from "vue";

/** 日志来源 */
export const LOG_SOURCE = {
  PUSH: "push",
  BATCH: "batch",
  RUNTIME: "runtime",
};

/** 日志中心的容量（三类合计，防止内存无限增长） */
const MAX_LOGS = 3000;

let seq = 0;

export const useSharedLogCenter = defineStore("sharedLogCenter", () => {
  /** @type {import('vue').Ref<Array<object>>} 统一日志条目 */
  const logs = ref([]);

  /**
   * 写入一条日志。
   * @param {object} entry 日志内容
   * @param {string} entry.source 来源（见 LOG_SOURCE）
   * @param {string} [entry.time] 时间字符串，缺省取当前
   * @param {string} [entry.type] 级别 info/success/warning/error
   * @param {string} [entry.tokenId] 账号 id
   * @param {string} [entry.tokenName] 账号名
   * @param {string} [entry.msg] 消息（推关风格）
   * @param {string} [entry.message] 消息（批量风格，二选一）
   */
  const append = (entry) => {
    if (!entry) return;
    const record = {
      id: ++seq,
      time: entry.time || new Date().toLocaleTimeString(),
      source: entry.source || LOG_SOURCE.BATCH,
      type: entry.type || "info",
      tokenId: entry.tokenId || "",
      tokenName: entry.tokenName || "",
      msg: entry.msg ?? entry.message ?? "",
      message: entry.message ?? entry.msg ?? "",
    };
    logs.value.push(record);
    if (logs.value.length > MAX_LOGS) {
      logs.value.splice(0, logs.value.length - MAX_LOGS);
    }
  };

  /** 批量写入（兼容老代码一次 push 多条） */
  const appendMany = (entries) => {
    if (!Array.isArray(entries)) return;
    entries.forEach(append);
  };

  /** 按来源取日志（'all' 表示全部） */
  const bySource = (source) =>
    source === "all" || !source
      ? logs.value
      : logs.value.filter((log) => log.source === source);

  /** 清空指定来源；不传则清空全部 */
  const clear = (source) => {
    if (!source || source === "all") {
      logs.value = [];
      return;
    }
    logs.value = logs.value.filter((log) => log.source !== source);
  };

  return {
    logs,
    append,
    appendMany,
    bySource,
    clear,
  };
});
