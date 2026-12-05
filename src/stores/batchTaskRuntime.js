/**
 * 后台定时任务执行引擎（headless runtime）。
 *
 * 目的：让「定时任务」不依赖 BatchDailyTasks 页面即可执行。
 * 之前 trigger 注册在 BatchDailyTasks 的 onMounted 里——如果用户直接打开
 * 推关页、从未访问批量日常页，调度器到点会静默空转。本引擎在 App 启动时
 * 装配并注册唯一的 trigger，因此单个网页即可同时跑推关 + 定时任务。
 *
 * 引擎复用 src/utils/batch 下现成的 39 个任务工厂，持有自己一套状态 ref，
 * 与页面组件相互独立（不会双队列：components 侧的 trigger 注册已改为委托本引擎）。
 * 连接使用模块级共享 connectionQueue（connectionManager.js），保证并发上限一致。
 */
import { createDiscreteApi } from "naive-ui";
import { defineStore } from "pinia";
import { computed, nextTick, reactive, ref } from "vue";
import { LOG_SOURCE, useSharedLogCenter } from "@/stores/sharedLogCenter";
import { HANDOFF_TIMEOUT_MS } from "@/stores/taskCoordinator";
import {
  calculateMonthProgress,
  chunkTokens,
  createTasksApex,
  createTasksArena,
  createTasksBottle,
  createTasksCampChallenge,
  createTasksDungeon,
  createTasksFootball,
  createTasksHangUp,
  createTasksItem,
  createTasksLegacy,
  createTasksStore,
  createTasksTower,
  createTasksXuanwuBlessing,
  getTodayStartSec,
  isTodayAvailable,
  normalizeBatchDelay,
  normalizeBatchSize,
  pickArenaTargetId,
  waitWithStop,
} from "@/utils/batch";
import {
  connectionQueue,
  createConnectionManager,
  getActivityStatus,
} from "@/utils/batch/connectionManager";
import { DailyTaskRunner } from "@/utils/dailyTaskRunner";
import {
  configureSharedTaskQueue,
  sharedTaskQueue,
} from "@/utils/taskExecutionQueue";

const DEFAULT_BATCH_SETTINGS = {
  commandDelay: 500,
  taskDelay: 500,
  actionDelay: 300,
  battleDelay: 500,
  refreshDelay: 1000,
  longDelay: 3000,
  maxActive: 2,
  connectionTimeout: 10000,
  reconnectDelay: 1000,
  taskTimeoutMinutes: 60,
  maxLogEntries: 1000,
};

const loadBatchSettings = () => {
  try {
    const raw = localStorage.getItem("batchSettings");
    return { ...DEFAULT_BATCH_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_BATCH_SETTINGS };
  }
};

const loadSettings = (tokenId) => {
  const defaults = {
    arenaFormation: 1,
    towerFormation: 1,
    bossFormation: 1,
    bossTimes: 2,
    claimBottle: true,
    payRecruit: true,
    openBox: true,
    arenaEnable: true,
    claimHangUp: true,
    claimEmail: true,
    blackMarketPurchase: true,
  };
  try {
    const raw = localStorage.getItem(`daily-settings:${tokenId}`);
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
};

export const useBatchTaskRuntime = defineStore("batchTaskRuntime", () => {
  const bootstrapped = ref(false);

  // 运行时状态（引擎自有，与页面组件隔离）
  const selectedTokens = ref([]);
  const tokenStatus = ref({});
  const isRunning = ref(false);
  const shouldStop = ref(false);
  const currentRunningTokenId = ref(null);
  const logs = ref([]);
  const batchSettings = reactive(loadBatchSettings());
  const currentSettings = ref({});
  const helperSettings = reactive({});
  const recipientIdInput = ref("");
  const recipientInfo = ref(null);
  const securityPassword = ref("");
  const giftQuantity = ref(1);
  const weirdTowerMaxClimb = ref(100);
  const logContainer = ref(null);
  const autoScrollLog = ref(true);

  // 脱离 provider 的 message（headless 场景无 n-message-provider 上下文）
  // 注意：createDiscreteApi 的 api 在 app.mount 时才注入，不能立即解构，
  // 否则 message 恒为 undefined，任务末尾 toast 会抛 cannot read 'success'。
  const discreteApi = createDiscreteApi(["message"]);
  const message = discreteApi.message
    ? discreteApi.message
    : { success() {}, error() {}, warning() {}, info() {} };

  let tokenStore = null;
  let taskCoordinator = null;
  let globalScheduler = null;

  const tokens = computed(() => tokenStore?.gameTokens || []);

  const sharedLogCenter = useSharedLogCenter();
  const addLog = (log) => {
    logs.value.push(log);
    sharedLogCenter.append({ ...log, source: LOG_SOURCE.RUNTIME });
    const max = batchSettings.maxLogEntries || 1000;
    if (logs.value.length > max) logs.value = logs.value.slice(-max);
  };

  // 连接管理：复用模块级共享队列，保证并发上限与页面一致
  let connManager = null;
  const ensureConnection = async (tokenId, maxRetries = 2, onSlotChange) => {
    const list = tokens.value;
    // 槽位归属由 connectionManager 在拿到槽位时直接回调通知，
    // 不能用 before/after 差值推断（等待期间他人释放会误判为未持有、导致槽位永久泄漏）。
    await connManager.ensureConnection(tokenId, list, maxRetries, onSlotChange);
  };
  const releaseConnectionSlot = () => connManager.releaseConnectionSlot();

  let deps = null;
  let taskRegistry = {};
  let queue = null;
  let settingsListenerBound = false;

  /**
   * 同步页面保存的运行参数。后台引擎在 App 启动时装配一次，若不接受后续
   * 配置变化，定时任务会一直使用旧的并发数/延迟/超时。
   */
  const applyBatchSettings = (settings) => {
    if (!settings || typeof settings !== "object") return;
    Object.keys(batchSettings).forEach((key) => {
      if (settings[key] !== undefined) batchSettings[key] = settings[key];
    });
    // delayConfig 是建 deps 时拷贝出的快照，只更新 batchSettings 会让
    // 任务工厂继续用旧的延迟值（页面改了设置但后台不生效）。
    if (deps?.delayConfig) {
      deps.delayConfig.command = batchSettings.commandDelay;
      deps.delayConfig.task = batchSettings.taskDelay;
      deps.delayConfig.action = batchSettings.actionDelay;
      deps.delayConfig.battle = batchSettings.battleDelay;
      deps.delayConfig.refresh = batchSettings.refreshDelay;
      deps.delayConfig.long = batchSettings.longDelay;
    }
    if (queue) configureSharedTaskQueue(batchSettings.taskTimeoutMinutes);
  };

  const syncBatchSettings = (settings) => applyBatchSettings(settings);

  const syncBatchSettingsFromStorage = () => {
    try {
      const raw = localStorage.getItem("batchSettings");
      if (raw) applyBatchSettings(JSON.parse(raw));
    } catch {
      // 配置损坏时保留当前内存值，不影响正在运行的任务
    }
  };

  const handleSettingsStorage = (event) => {
    if (event.key === "batchSettings" || event.key === null) {
      syncBatchSettingsFromStorage();
    }
  };
  const bindSettingsListener = () => {
    if (settingsListenerBound || typeof window === "undefined") return;
    settingsListenerBound = true;
    window.addEventListener("storage", handleSettingsStorage);
  };
  const dispose = () => {
    if (settingsListenerBound && typeof window !== "undefined") {
      window.removeEventListener("storage", handleSettingsStorage);
    }
    settingsListenerBound = false;
  };

  const buildDeps = () => ({
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
    delayConfig: {
      command: batchSettings.commandDelay,
      task: batchSettings.taskDelay,
      action: batchSettings.actionDelay,
      battle: batchSettings.battleDelay,
      refresh: batchSettings.refreshDelay,
      long: batchSettings.longDelay,
    },
    logs,
    logContainer,
    autoScrollLog,
    nextTick,
    currentSettings,
    helperSettings,
    weirdTowerMaxClimb,
    recipientIdInput,
    recipientInfo,
    securityPassword,
    giftQuantity,
    pickArenaTargetId,
    getTodayStartSec,
    isTodayAvailable,
    calculateMonthProgress,
    loadSettings,
  });

  const buildTaskRegistry = () => {
    const hangUp = createTasksHangUp(deps);
    const bottle = createTasksBottle(deps);
    const tower = createTasksTower(deps);
    const item = createTasksItem(deps);
    const dungeon = createTasksDungeon(deps);
    const arena = createTasksArena(deps);
    const store = createTasksStore(deps);
    const legacy = createTasksLegacy(deps);
    const football = createTasksFootball(deps);
    const apex = createTasksApex(deps);
    const camp = createTasksCampChallenge(deps);
    const xuanwu = createTasksXuanwuBlessing(deps);

    return {
      ...hangUp,
      ...bottle,
      ...tower,
      ...item,
      ...dungeon,
      ...arena,
      ...store,
      ...legacy,
      ...football,
      ...apex,
      ...camp,
      ...xuanwu,
      startBatch,
      claimHangUpRewards: hangUp.claimHangUpRewards,
      batchAddHangUpTime: hangUp.batchAddHangUpTime,
      resetBottles: bottle.resetBottles,
      batchlingguanzi: bottle.batchlingguanzi,
      climbTower: tower.climbTower,
      climbWeirdTower: tower.climbWeirdTower,
      batchOpenBox: item.batchOpenBox,
      batchOpenBoxByPoints: item.batchOpenBoxByPoints,
      batchFish: item.batchFish,
      batchRecruit: item.batchRecruit,
      batcharenafight: arena.batcharenafight,
      batchLegacyGiftSendEnhanced: legacy.batchLegacyGiftSendEnhanced,
    };
  };

  /** 精简版 startBatch：用 DailyTaskRunner 执行日常（定时任务表里的核心任务） */
  const startBatch = async (options = {}) => {
    const { tokens: runTokens = null } = options;
    const tokenList = runTokens ?? selectedTokens.value;
    if (!tokenList.length) return;
    isRunning.value = true;
    shouldStop.value = false;
    tokenList.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });
    const promises = tokenList.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: "账号已移除，跳过执行",
          type: "error",
        });
        return;
      }
      let ownsSlot = false;
      try {
        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });
        const runner = new DailyTaskRunner(tokenStore, {
          commandDelay: batchSettings.commandDelay,
          taskDelay: batchSettings.taskDelay,
        });
        await runner.run(tokenId, {
          shouldStop: () => shouldStop.value,
          onLog: (log) =>
            addLog({ ...log, message: `${token.name}: ${log.message}` }),
        });
        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name}: ${error.message}`,
          type: error.interrupted ? "warning" : "error",
        });
      } finally {
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
      }
    });
    try {
      await Promise.all(promises);
    } finally {
      isRunning.value = false;
    }
  };

  /** 执行单个定时任务 */
  const executeScheduledTask = async (task) => {
    addLog({
      time: new Date().toLocaleTimeString(),
      message: `=== 开始执行定时任务: ${task.name} ===`,
      type: "info",
    });
    // available 提到 try 外，finally 只释放真正 acquire 的账号，
    // 避免对已删除账号 releaseConnection 误关别人的连接（P2 #6）
    const available = (task.selectedTokens || []).filter((id) =>
      tokens.value.some((t) => t.id === id),
    );
    let renewTimer = null; // 执行期握手续期定时器，finally 统一清理
    const taskResult = { success: true, failures: [], skipped: [] };
    try {
      if (!available.length) return taskResult;

      // 账号占用协调：只对正在推关的账号请求 ACK 握手。
      // 超时与推关侧 HANDOFF_TIMEOUT_MS 共用同一常量，并有进度日志，
      // 避免「等待 90 秒后照常执行」与长战斗并发。
      available.forEach((id) => {
        if (taskCoordinator) taskCoordinator.requestForScheduled(id);
        tokenStore.acquireConnection(id, "scheduled");
      });
      const start = Date.now();
      let nextProgressLog = 10 * 1000;
      while (Date.now() - start < HANDOFF_TIMEOUT_MS) {
        const pending = taskCoordinator
          ? taskCoordinator.pendingHandoff(available)
          : [];
        if (!pending.length) break;
        const elapsed = Date.now() - start;
        if (elapsed >= nextProgressLog) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== 定时任务 ${task.name} 等待 ${pending.length} 个账号让出，已等待 ${Math.round(elapsed / 1000)} 秒 ===`,
            type: "info",
          });
          nextProgressLog += 10 * 1000;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const timedOut = taskCoordinator
        ? taskCoordinator.pendingHandoff(available).length > 0
        : false;
      if (timedOut) {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 定时任务 ${task.name} 等待让出超时（${HANDOFF_TIMEOUT_MS / 1000} 秒），可能与推关并发，请缩短战斗或关闭联动 ===`,
          type: "warning",
        });
      }

      // 执行期心跳：每 2 分钟续期握手，防止长任务超过 TTL 后推关误判已释放
      renewTimer = taskCoordinator
        ? setInterval(
            () => {
              available.forEach((id) => taskCoordinator.renewHandshake(id));
            },
            2 * 60 * 1000,
          )
        : null;

      selectedTokens.value = [...available];
      shouldStop.value = false;
      const batches = task.batchDelayEnabled
        ? chunkTokens(available, normalizeBatchSize(task.batchSize))
        : [available];
      const delay = task.batchDelayEnabled
        ? normalizeBatchDelay(task.batchDelaySeconds)
        : 0;

      for (let i = 0; i < batches.length; i++) {
        if (i > 0 && delay > 0) {
          const done = await waitWithStop(delay * 1000, () => shouldStop.value);
          if (!done) break;
        }
        selectedTokens.value = [...batches[i]];
        for (const name of task.selectedTasks || []) {
          // 活动时段校验：原来只在页面版执行器中存在，移除第二套执行器后
          // 必须在此保留，否则到点任务会在非开放时段运行。
          const activity = getActivityStatus();
          const closedWindow = [
            [
              ["batchbaoku45", "batchbaoku13"],
              activity.isbaokuActivityOpen,
              "宝库",
            ],
            [
              ["batchmengjing", "batchBuyDreamItems"],
              activity.ismengjingActivityOpen,
              "梦境",
            ],
            [
              ["batchTopUpArena", "batcharenafight"],
              activity.isarenaActivityOpen,
              "竞技场",
            ],
            [
              [
                "climbWeirdTower",
                "batchUseItems",
                "batchMergeItems",
                "batchClaimFreeEnergy",
              ],
              activity.isWeirdTowerActivityOpen,
              "怪异塔",
            ],
          ].find(([names, open]) => names.includes(name) && !open);
          if (closedWindow) {
            taskResult.skipped.push(name);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `跳过任务: ${name}（不在${closedWindow[2]}开放时间）`,
              type: "warning",
            });
            continue;
          }

          const fn = Object.hasOwn(taskRegistry, name)
            ? taskRegistry[name]
            : undefined;
          if (typeof fn !== "function") {
            taskResult.failures.push(name);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `任务函数不存在: ${name}`,
              type: "error",
            });
            continue;
          }
          // 逐账号日志：让用户能看到定时任务在每个账号上的执行进度，
          // 而不只是「任务开始/完成」两条总日志。
          const batchNames = selectedTokens.value
            .map((id) => tokens.value.find((t) => t.id === id)?.name || id)
            .join("、");
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `任务「${name}」开始执行，涉及账号(${selectedTokens.value.length}): ${batchNames}`,
            type: "info",
          });
          try {
            if (
              [
                "batchOpenBox",
                "batchOpenBoxByPoints",
                "batchFish",
                "batchRecruit",
                "batchLegacyGiftSendEnhanced",
              ].includes(name)
            ) {
              await fn(true);
            } else if (name === "batchApplyLegion") {
              await fn(task.legionApplyTargetId);
            } else {
              await fn();
            }
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `任务「${name}」执行完成，涉及账号(${selectedTokens.value.length}): ${batchNames}`,
              type: "success",
            });
          } catch (e) {
            taskResult.failures.push(name);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `任务 ${name} 失败: ${e.message}`,
              type: "error",
            });
          }
        }
      }
      taskResult.success = taskResult.failures.length === 0;
      addLog({
        time: new Date().toLocaleTimeString(),
        message: taskResult.success
          ? `=== 定时任务执行完成: ${task.name} ===`
          : `=== 定时任务部分失败: ${task.name}（${taskResult.failures.join("、")}）===`,
        type: taskResult.success ? "success" : "error",
      });
    } catch (error) {
      taskResult.success = false;
      taskResult.failures.push("*");
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `=== 定时任务执行失败: ${error.message} ===`,
        type: "error",
      });
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      // 任务已正常结束：清掉提前预约记录。握手由 releaseFromScheduled
      // 写成 released，推关方据此恢复，不能再走「取消预约」把信号抹掉。
      globalScheduler?.clearPreemptRecords(task.id);
      available.forEach((id) => {
        if (taskCoordinator) taskCoordinator.releaseFromScheduled(id);
        tokenStore.releaseConnection(id, "scheduled");
      });
    }
    return taskResult;
  };

  /** 应用启动时调用：装配依赖并注册到全局调度器 */
  const bootstrap = async () => {
    if (bootstrapped.value) return;
    const { useTokenStore } = await import("@/stores/tokenStore");
    const { useTaskCoordinator } = await import("@/stores/taskCoordinator");
    const { useGlobalTaskScheduler } =
      await import("@/stores/globalTaskScheduler");
    tokenStore = useTokenStore();
    taskCoordinator = useTaskCoordinator();
    globalScheduler = useGlobalTaskScheduler();

    // 页面可能在引擎启动后才保存配置，这里先补一次再监听后续变化
    syncBatchSettingsFromStorage();
    bindSettingsListener();

    connManager = createConnectionManager({
      tokenStore,
      batchSettings,
      addLog,
    });
    deps = buildDeps();
    taskRegistry = buildTaskRegistry();
    // 页面手动批量与后台定时任务共用同一个队列实例
    queue = sharedTaskQueue;
    configureSharedTaskQueue(batchSettings.taskTimeoutMinutes);

    globalScheduler.registerTrigger(
      (task, options) => enqueueScheduledTask(task, options),
      (msg, type) =>
        addLog({ time: new Date().toLocaleTimeString(), message: msg, type }),
    );
    globalScheduler.registerPreempt((task) => {
      if (!taskCoordinator.isEnabled()) return;
      (task.selectedTokens || []).forEach((id) =>
        taskCoordinator.requestForScheduled(id),
      );
    });
    globalScheduler.registerPreemptCancel((record) => {
      if (!taskCoordinator.isEnabled()) return;
      taskCoordinator.releasePreemptHandshakes(record?.selectedTokens || []);
    });

    bootstrapped.value = true;
  };

  /**
   * 统一的定时任务入队入口。页面「立即执行」与全局调度器都走这里，
   * 保证同一 task.id 只在一个队列中存在，避免两套队列并发操作同一账号。
   */
  const enqueueScheduledTask = (task, options = {}) => {
    // 只有到点触发路径持有租约。页面「立即执行」没有租约，
    // 绝不能在这里续期/释放：那会误归还到点任务持有的跨标签租约，
    // 让另一个标签页在任务仍在执行时抢跑同一任务。
    const ownsLease = Boolean(options.ownsLease);
    if (!ownsLease && globalScheduler?.isTaskLeasedByOther?.(task.id)) {
      return {
        enqueued: false,
        reason: "任务已在其他标签页执行",
        reasonCode: "leased",
      };
    }
    const run = async () => {
      // 到点触发时全局调度器已拿到跨标签页租约；执行期持续续期，
      // 结束后归还，避免其他标签页在长任务运行中抢跑同一任务。
      const leaseTimer =
        globalScheduler && ownsLease
          ? setInterval(
              () => globalScheduler.renewTaskLease(task.id),
              60 * 1000,
            )
          : null;
      try {
        const result = await executeScheduledTask(task);
        // 有子任务失败时回滚去重标记，让调度器在宽限期内补跑；
        // 成功则清零失败计数，避免历史失败影响下次执行。
        if (globalScheduler) {
          if (result && result.success === false) {
            globalScheduler.noteTaskFailure(task.id);
          } else {
            globalScheduler.clearTaskFailure(task.id);
          }
        }
        return result;
      } finally {
        if (leaseTimer) clearInterval(leaseTimer);
        if (ownsLease) globalScheduler?.releaseTaskLease(task.id);
      }
    };
    const result = queue.enqueue({
      id: `sched:${task.id}`,
      name: `定时任务 ${task.name}`,
      run,
      onAbort: () => {
        shouldStop.value = true;
      },
      // 排队任务被「停止」清空或排队超时丢弃时，run/finally 不会执行，
      // 必须在这里归还租约和去重标记，否则会悬挂到 TTL 过期。
      onDrop: () => {
        if (!ownsLease || !globalScheduler) return;
        globalScheduler.releaseTaskLease(task.id);
        globalScheduler.clearExecutionMarker(task.id);
        globalScheduler.clearTaskFailure(task.id);
      },
    });
    // 入队失败时不再由引擎释放租约：调度器会按 reasonCode 区分
    // 「任务仍在执行/排队」（保持租约）与真正失败（回滚租约）。
    return result;
  };

  return {
    bootstrapped,
    logs,
    batchSettings,
    bootstrap,
    executeScheduledTask,
    enqueueScheduledTask,
    syncBatchSettings,
    dispose,
    taskQueue: sharedTaskQueue,
  };
});
