/**
 * 全局日志中心。
 *
 * 把三类日志集中到一处，供「战斗推关」和「批量日常」两个页面的日志栏共享：
 *   - push    主线推关
 *   - batch   批量日常（手动执行 / 页面内操作）
 *   - runtime 后台定时任务（batchTaskRuntime，单网页后台执行）
 *
 * 两个页面的日志栏都从这里读取，通过来源按钮切换显示，因此后台定时任务的
 * 日志也能在任意页面看到。日志同时落到 localStorage，并通过 storage 事件
 * 在标签页之间同步，刷新页面也不会丢。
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
/** 落盘容量：只保留最近一批，避免 localStorage 被写爆 */
const PERSIST_LOGS = 1000;
const STORAGE_KEY = "sharedLogCenterLogs";

let seq = 0;
const tabId = `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const hasStorage = () => typeof localStorage !== "undefined";

export const useSharedLogCenter = defineStore("sharedLogCenter", () => {
  /** @type {import('vue').Ref<Array<object>>} 统一日志条目 */
  const logs = ref([]);

  const normalize = (entry) => ({
    id: Number(entry?.id) || ++seq,
    uid: entry?.uid || `${tabId}:${seq}`,
    time: entry?.time || new Date().toLocaleTimeString(),
    source: entry?.source || LOG_SOURCE.BATCH,
    type: entry?.type || "info",
    tokenId: entry?.tokenId || "",
    tokenName: entry?.tokenName || "",
    msg: entry?.msg ?? entry?.message ?? "",
    message: entry?.message ?? entry?.msg ?? "",
  });

  const hydrate = () => {
    if (!hasStorage()) return;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      logs.value = parsed.slice(-MAX_LOGS).map(normalize);
      seq = Math.max(seq, ...logs.value.map((entry) => entry.id || 0));
    } catch {
      // 落盘日志损坏时从空列表开始，不影响当前页面
    }
  };

  hydrate();

  let persistTimer = null;
  const persist = () => {
    if (!hasStorage()) return;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify(logs.value.slice(-PERSIST_LOGS)),
        );
      } catch {
        // 存储满了就只保留内存日志
      }
    }, 300);
    persistTimer.unref?.();
  };

  // 跨标签页同步：按 uid 合并，避免同一条日志被重复插入
  if (
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    window.addEventListener("storage", (event) => {
      if (event.key !== STORAGE_KEY || !event.newValue) return;
      try {
        const incoming = JSON.parse(event.newValue);
        if (!Array.isArray(incoming)) return;
        const known = new Set(logs.value.map((entry) => entry.uid));
        const merged = [
          ...logs.value,
          ...incoming.filter((entry) => !known.has(entry?.uid)).map(normalize),
        ];
        logs.value = merged.slice(-MAX_LOGS);
        seq = Math.max(seq, ...logs.value.map((entry) => entry.id || 0));
      } catch {
        // 忽略其他标签页写入的损坏内容
      }
    });
  }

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
    logs.value.push(normalize(entry));
    if (logs.value.length > MAX_LOGS) {
      logs.value.splice(0, logs.value.length - MAX_LOGS);
    }
    persist();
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
    } else {
      logs.value = logs.value.filter((log) => log.source !== source);
    }
    persist();
  };

  return {
    logs,
    append,
    appendMany,
    bySource,
    clear,
  };
});
