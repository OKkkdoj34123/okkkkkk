import { pickArenaTargetId } from "../arenaTarget.js";

export { pickArenaTargetId };

/**
 * WebSocket连接管理器
 */

// 全局连接队列控制 - 限制并发连接数
export const connectionQueue = { active: 0 };

/**
 * 创建连接管理器
 * @param {object} options - 配置选项
 * @param {object} options.tokenStore - Token存储
 * @param {object} options.batchSettings - 批量设置
 * @param {function} options.addLog - 日志添加函数
 * @returns {object} - 连接管理器对象
 */
export function createConnectionManager({ tokenStore, batchSettings, addLog }) {
  /**
   * 等待连接槽位
   */
  const waitForConnectionSlot = async (
    timeout = 60000,
    shouldStop = () => false,
  ) => {
    const start = Date.now();
    while (connectionQueue.active >= batchSettings.maxActive) {
      // 用户点停止时立刻退出，不再占着等待队列
      if (shouldStop()) {
        const error = new Error("批量任务已停止，取消等待连接槽位");
        error.interrupted = true;
        throw error;
      }
      // 防止槽位泄漏时永久卡死：超时抛错，让上层标记该账号失败并继续
      if (Date.now() - start >= timeout) {
        throw new Error("等待连接槽位超时");
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    connectionQueue.active++;
  };

  /**
   * 释放连接槽位
   */
  const releaseConnectionSlot = () => {
    if (connectionQueue.active > 0) {
      connectionQueue.active--;
    }
  };

  /**
   * 等待连接建立
   * @param {string} tokenId - Token ID
   * @param {number} timeout - 超时时间
   */
  const waitForConnection = async (
    tokenId,
    timeout = batchSettings.connectionTimeout,
  ) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const status = tokenStore.getWebSocketStatus(tokenId);
      if (status === "connected") return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  };

  /**
   * 确保连接建立
   * @param {string} tokenId - Token ID
   * @param {object} tokens - Tokens列表
   * @param {number} maxRetries - 最大重试次数
   */
  const ensureConnection = async (
    tokenId,
    tokens,
    maxRetries = 2,
    onSlotChange = null,
    shouldStop = () => false,
  ) => {
    const latestToken = tokens.find((t) => t.id === tokenId);
    if (!latestToken) {
      throw new Error(`Token not found: ${tokenId}`);
    }

    const status = tokenStore.getWebSocketStatus(tokenId);
    let connected = status === "connected";
    let ownsSlot = false;

    try {
      if (!connected) {
        // 等待连接槽位，限制并发连接数。
        // 拿到槽位后立即通知调用方「本账号持有槽位」，由对方在结束时释放；
        // 不能用 before/after 差值推断（等待期间他人释放会导致误判、槽位泄漏）。
        await waitForConnectionSlot(60000, shouldStop);
        ownsSlot = true;
        if (typeof onSlotChange === "function") onSlotChange(true);

        // 首次连接 + 最多 maxRetries 次重连，每次退避递增（1x/2x/3x），
        // 避免「只重连一次就放弃」以及瞬时抖动导致的误失败。
        let attempt = 0;
        while (!connected && attempt <= maxRetries) {
          if (attempt > 0) {
            const delay = batchSettings.reconnectDelay * attempt;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `连接超时，${attempt}/${maxRetries} 次重连，等待 ${delay}ms...`,
              type: "warning",
            });
            tokenStore.closeWebSocketConnection(tokenId);
            await new Promise((r) => setTimeout(r, delay));
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `正在重连 (${attempt}/${maxRetries})...`,
              type: "info",
            });
          } else {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `正在连接... (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
              type: "info",
            });
          }

          // 账号可能在重连等待期间被删除；必须再次判空，否则会抛 TypeError
          // 并跳过槽位释放，造成 connectionQueue.active 只增不减。
          const currentToken = tokens.find((t) => t.id === tokenId);
          if (!currentToken) {
            throw new Error(`Token not found during retry: ${tokenId}`);
          }
          tokenStore.createWebSocketConnection(
            tokenId,
            currentToken.token,
            currentToken.wsUrl,
          );
          connected = await waitForConnection(tokenId);
          attempt++;
        }

        if (!connected) {
          throw new Error(`连接失败 (重试 ${maxRetries} 次仍超时)`);
        }
      }

      // 连接成功，槽位保持占用，直到任务完成后手动释放
      // Initialize Game Data (Critical for Battle Version and Session)
      try {
        // Fetch Role Info first (Standard flow)
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "role_getroleinfo",
          {},
          5000,
        );

        // Fetch Battle Version
        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "fight_startlevel",
          {},
          5000,
        );
        if (res?.battleData?.version) {
          tokenStore.setBattleVersion(res.battleData.version);
        }
      } catch (e) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `初始化数据失败: ${e.message}`,
          type: "warning",
        });
      }

      return true;
    } catch (error) {
      // 任何异常路径都归还槽位，避免后续账号无限等待
      if (ownsSlot) {
        try {
          tokenStore.closeWebSocketConnection(tokenId);
        } finally {
          releaseConnectionSlot();
          if (typeof onSlotChange === "function") onSlotChange(false);
        }
      }
      throw error;
    }
  };

  /**
   * 关闭连接并释放槽位
   * @param {string} tokenId - Token ID
   * @param {string} tokenName - Token名称
   */
  const closeConnection = (tokenId, tokenName) => {
    tokenStore.closeWebSocketConnection(tokenId);
    releaseConnectionSlot();
    addLog({
      time: new Date().toLocaleTimeString(),
      message: `${tokenName} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
      type: "info",
    });
  };

  return {
    connectionQueue,
    waitForConnectionSlot,
    releaseConnectionSlot,
    waitForConnection,
    ensureConnection,
    closeConnection,
  };
}

/**
 * 活动状态辅助函数
 * @returns {object} - 活动状态
 */
export const getActivityStatus = () => {
  const now = new Date();
  const day = now.getDay();
  const hour = now.getHours();

  // 计算当前活动周
  const start = new Date("2025-12-12T12:00:00"); // 起始时间：黑市周开始
  const weekDuration = 7 * 24 * 60 * 60 * 1000; // 一周毫秒数
  const cycleDuration = 3 * weekDuration; // 三周期毫秒数

  const elapsed = now - start;
  let currentActivityWeek = null;

  if (elapsed >= 0) {
    const cyclePosition = elapsed % cycleDuration;
    if (cyclePosition < weekDuration) {
      currentActivityWeek = "黑市周";
    } else if (cyclePosition < 2 * weekDuration) {
      currentActivityWeek = "招募周";
    } else {
      currentActivityWeek = "宝箱周";
    }
  }

  return {
    // 梦境活动开放 (周日、周一、周三、周四)
    ismengjingActivityOpen: day === 0 || day === 1 || day === 3 || day === 4,
    // 宝库活动开放 (非周一、周二)
    isbaokuActivityOpen: day !== 1 && day !== 2,
    // 竞技场活动开放 (6点到22点)
    isarenaActivityOpen: hour >= 6 && hour < 22,
    // 当前活动周
    currentActivityWeek,
    // 怪异塔活动开放 (黑市周，且周五 12 点后才开放)。
    // 之前后台只判断「黑市周」，页面还要求周五 12 点后，导致周五上午
    // 定时任务误跑怪异塔。统一在这里判定，页面与后台共用同一结果。
    isWeirdTowerActivityOpen:
      currentActivityWeek === "黑市周" && !(day === 5 && hour < 12),
  };
};

/**
 * 日期辅助函数
 * @returns {number} - 今日开始时间戳（秒）
 */
export const getTodayStartSec = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
};

/**
 * 检查今日是否可用
 * @param {number} lastTimeSec - 上次使用时间戳（秒）
 * @returns {boolean} - 今日是否可用
 */
export const isTodayAvailable = (lastTimeSec) => {
  if (!lastTimeSec || typeof lastTimeSec !== "number") return true;
  return lastTimeSec < getTodayStartSec();
};

/**
 * 计算月度任务进度
 * @returns {number} - 进度百分比（0-1）
 */
export const calculateMonthProgress = () => {
  const now = new Date();
  const daysInMonth = new Date(
    now.getFullYear(),
    now.getMonth() + 1,
    0,
  ).getDate();
  const dayOfMonth = now.getDate();
  return Math.min(1, Math.max(0, dayOfMonth / daysInMonth));
};
