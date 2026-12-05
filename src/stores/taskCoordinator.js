/**
 * 账号占用协调器。
 *
 * 目的：让「主线推关」和「定时任务」能安全共用同一个账号。
 * 规则：定时任务优先。定时任务要占用某账号时，推关在「当前战斗结算后」
 * 让出账号；定时任务执行完再通知推关恢复。
 *
 * 支持两级控制：
 *   1. 全局开关 enabled —— 关闭时所有协调逻辑不生效（完全回到原行为）；
 *   2. 账号粒度 —— 只有正在推关的账号才会被请求让出，未推关的账号
 *      （例如定时任务选了 A/B/C，但只有 A/C 在推关）不会被阻塞。
 *
 * 跨标签页用完整的 ACK 握手协议（见下方 HANDSHAKE 说明），保证发起方
 * 真正等到推关方确认让出后才执行，而不是靠提前量赌时序。
 *
 * 这一层只维护状态与信号，不碰 WebSocket、不碰游戏命令，便于单测。
 */
import { defineStore } from "pinia";
import { computed, reactive, ref } from "vue";

/**
 * 跨标签页 ACK 握手协议。共享表结构：
 *   { [tokenId]: { state: "requested"|"acked"|"released", by: tabId,
 *                  at: timestamp, ackBy?: tabId, ackAt?: timestamp } }
 * 时序：请求方写 requested → 推关方战斗结算后写 acked →
 *       请求方看到 acked 才执行 → 请求方结束写 released → 推关方恢复。
 */
const SHARED_REQUESTS_KEY = "taskCoordinatorRequests";
/**
 * 推关声明表：{ [tokenId]: { by: tabId, at: timestamp } }
 * 推关方声明「我在推这个账号」，定时任务方据此判断哪些账号需要 ACK 握手，
 * 避免对没在推关的账号（例如定时任务选了 A/B/C 但只 A/C 推关）白等 ACK。
 */
const PUSHING_CLAIMS_KEY = "taskCoordinatorPushingClaims";
/**
 * 请求/ACK 有效期：65 分钟。需大于定时任务最长运行时长（默认 60 分钟），
 * 否则长任务执行中握手过期，推关侧会误判「已释放」而并发战斗。
 * 执行期由 renewHandshake 定期续期；此值作为标签页崩溃后的最终兜底上限。
 */
export const REQUEST_TTL = 65 * 60 * 1000;
/** 推关声明有效期：30 分钟（长于一场战斗），由推关循环定期刷新 */
const CLAIM_TTL = 30 * 60 * 1000;
/**
 * 请求方等待推关 ACK 的上限：10 分钟。
 * 这是「定时任务愿意等多久才拿到账号」的时间，不是推关方等待任务结束的时间。
 */
export const HANDOFF_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 推关方等待定时任务释放的上限：略大于握手有效期（65 分钟）。
 * 之前这里错误复用了请求方的 10 分钟，长任务超过 10 分钟后推关直接停止，
 * 即使任务结束也不会恢复。现在超过一次任务的最长可能时长才放弃，
 * 正常结束由 released 信号驱动，超时仅作为标签页崩溃后的兜底。
 */
export const PUSH_HANDOFF_TIMEOUT_MS = REQUEST_TTL + 60 * 1000;

/** 账号占用者：idle 空闲 / pushing 推关中 / scheduled 定时任务中 */
export const OWNER = {
  IDLE: "idle",
  PUSHING: "pushing",
  SCHEDULED: "scheduled",
};

/** 握手状态 */
export const HANDSHAKE = {
  REQUESTED: "requested",
  ACKED: "acked",
  RELEASED: "released",
};

const COORDINATION_KEY = "taskCoordinationEnabled";

const makeSlot = () => ({
  owner: OWNER.IDLE,
  /** 推关是否已在该账号上软暂停（保留连接与状态，只停循环） */
  pushPaused: false,
  /** 是否有定时任务正在等待该账号让出（推关据此决定是否暂停） */
  scheduledWaiting: false,
  updatedAt: 0,
});

/** 生成本标签页唯一 id（用于区分自己写的和其他标签页写的握手消息） */
const makeTabId = () => {
  try {
    const existing = sessionStorage.getItem("taskCoordinatorTabId");
    if (existing) return existing;
    const id = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem("taskCoordinatorTabId", id);
    return id;
  } catch {
    return `tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }
};

/** 读取全局开关（localStorage 不可用返回默认 false） */
const readEnabled = () => {
  try {
    return localStorage.getItem(COORDINATION_KEY) === "1";
  } catch {
    return false;
  }
};

/** 写入全局开关，供同一标签页与其他标签页共享同一份状态 */
const writeEnabled = (value) => {
  try {
    // 保留 "0" 而非删除键，维持与既有备份/外部读取约定的兼容。
    localStorage.setItem(COORDINATION_KEY, value ? "1" : "0");
  } catch {
    // localStorage 不可用（隐私模式等）时仅保留内存状态
  }
};

export const useTaskCoordinator = defineStore("taskCoordinator", () => {
  /** 全局联动开关：默认关闭，打开才启用「定时任务+推关」协调 */
  const enabled = ref(readEnabled());

  // 跨标签页同步：任一标签页切换开关后，其余标签页的 ref 必须同步更新，
  // 否则会出现「推关页已开启、定时任务页仍按关闭逻辑执行」的单向握手失效。
  let storageListenerBound = false;
  const handleStorage = (event) => {
    if (event.key === COORDINATION_KEY || event.key === null) {
      enabled.value = readEnabled();
    }
  };
  if (
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    storageListenerBound = true;
    window.addEventListener("storage", handleStorage);
  }

  const dispose = () => {
    if (storageListenerBound && typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
    storageListenerBound = false;
  };

  /** 本标签页唯一标识 */
  const tabId = makeTabId();

  /** @type {Record<string, ReturnType<typeof makeSlot>>} */
  const slots = reactive({});

  const ensureSlot = (tokenId) => {
    if (!slots[tokenId]) slots[tokenId] = makeSlot();
    return slots[tokenId];
  };

  const getSlot = (tokenId) => slots[tokenId] || makeSlot();

  // ---- 跨标签页推关声明表 ----
  const readClaims = () => {
    try {
      const raw = localStorage.getItem(PUSHING_CLAIMS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  };

  const writeClaims = (claims) => {
    try {
      localStorage.setItem(PUSHING_CLAIMS_KEY, JSON.stringify(claims));
    } catch {
      // ignore
    }
  };

  /** 声明本标签页正在推某账号（刷新时间戳） */
  const claimPushing = (tokenId) => {
    const claims = readClaims();
    claims[tokenId] = { by: tabId, at: Date.now() };
    writeClaims(claims);
  };

  /** 取消本标签页的推关声明（仅当声明是自己的） */
  const unclaimPushing = (tokenId) => {
    const claims = readClaims();
    if (claims[tokenId]?.by === tabId) {
      delete claims[tokenId];
      writeClaims(claims);
    }
  };

  /** 是否有有效的推关声明（跨标签页判断账号是否在推关） */
  const hasPushClaim = (tokenId) => {
    const claim = readClaims()[tokenId];
    return Boolean(
      claim &&
      claim.by &&
      Number.isFinite(claim.at) &&
      Date.now() - claim.at < CLAIM_TTL,
    );
  };

  // ---- 跨标签页 ACK 握手共享表 ----
  const readHandshakes = () => {
    try {
      const raw = localStorage.getItem(SHARED_REQUESTS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  };

  const writeHandshakes = (handshakes) => {
    try {
      localStorage.setItem(SHARED_REQUESTS_KEY, JSON.stringify(handshakes));
    } catch {
      // localStorage 不可用则退化为单标签页协调
    }
  };

  /**
   * 读取某账号的有效握手记录（过期视为无）。
   * 过期时间以 expiresAt 为准：每次状态推进（ACK/released）都会刷新它，
   * 避免长任务从「请求时刻」算 TTL 而在执行中途过期、导致推关提前恢复并发。
   */
  const getHandshake = (tokenId) => {
    const h = readHandshakes()[tokenId];
    if (!h || typeof h !== "object") return null;
    const expiry = Number.isFinite(h.expiresAt)
      ? h.expiresAt
      : Number.isFinite(h.at)
        ? h.at + REQUEST_TTL
        : 0;
    if (!expiry || Date.now() >= expiry) return null;
    return h;
  };

  /**
   * 请求方发起握手：写 requested（仅当无其他标签页的有效请求时）。
   * @returns {boolean} 是否成功发起（false=已有他人请求，避免重复）
   */
  const requestForScheduled = (tokenId) => {
    if (!enabled.value) return false;
    const slot = ensureSlot(tokenId);
    const localPush = slot.owner === OWNER.PUSHING || slot.scheduledWaiting;
    const remotePush = hasPushClaim(tokenId);
    // 账号没在推关（本地或跨标签页）：无需让出，直接执行定时任务
    if (!localPush && !remotePush) return false;

    const handshakes = readHandshakes();
    const existing = handshakes[tokenId];
    // 已有其他标签页的有效未完成请求：不重复发起
    if (
      existing &&
      typeof existing === "object" &&
      Number.isFinite(existing.expiresAt ? existing.expiresAt : existing.at) &&
      Date.now() < (existing.expiresAt ?? existing.at + REQUEST_TTL) &&
      existing.state !== HANDSHAKE.RELEASED
    ) {
      return false;
    }
    handshakes[tokenId] = {
      state: HANDSHAKE.REQUESTED,
      by: tabId,
      at: Date.now(),
      expiresAt: Date.now() + REQUEST_TTL,
    };
    writeHandshakes(handshakes);

    slot.scheduledWaiting = true;
    slot.updatedAt = Date.now();
    return true;
  };

  /**
   * 请求方是否已收到 ACK。用于决定定时任务是否可以开始执行。
   * 只有由本标签页发起、且对方已写 acked 的记录才算数。
   */
  const hasAck = (tokenId) => {
    const h = getHandshake(tokenId);
    return Boolean(
      h && h.state === HANDSHAKE.ACKED && h.ackBy && h.ackBy !== tabId,
    );
  };

  /**
   * 推关方：检查是否有其他标签页请求本账号让出（requested 状态）。
   */
  const hasIncomingRequest = (tokenId) => {
    const h = getHandshake(tokenId);
    return Boolean(
      h && h.state === HANDSHAKE.REQUESTED && h.by && h.by !== tabId,
    );
  };

  /**
   * 推关方：确认让出，写 acked。只有其他标签页的请求能 ACK（防自问自答）。
   * @returns {boolean} 是否成功写入 ACK
   */
  const ackForPush = (tokenId) => {
    const handshakes = readHandshakes();
    const h = handshakes[tokenId];
    if (!h || h.state !== HANDSHAKE.REQUESTED || !h.by || h.by === tabId) {
      return false;
    }
    handshakes[tokenId] = {
      ...h,
      state: HANDSHAKE.ACKED,
      ackBy: tabId,
      ackAt: Date.now(),
      expiresAt: Date.now() + REQUEST_TTL, // ACK 后重新计时，长任务不中途过期
    };
    writeHandshakes(handshakes);
    return true;
  };

  /**
   * 请求方：任务结束，写 released。推关方据此恢复。
   */
  const releaseFromScheduled = (tokenId) => {
    const handshakes = readHandshakes();
    const h = handshakes[tokenId];
    // 只有本标签页发起的请求才由本标签页释放
    if (h && h.by === tabId) {
      handshakes[tokenId] = {
        ...h,
        state: HANDSHAKE.RELEASED,
        at: Date.now(),
        expiresAt: Date.now() + REQUEST_TTL, // 刷新 TTL，给推关方足够的恢复时间
      };
      writeHandshakes(handshakes);
    }
    const slot = ensureSlot(tokenId);
    if (slot.owner === OWNER.SCHEDULED) {
      slot.owner = OWNER.IDLE;
      slot.pushPaused = true;
      slot.updatedAt = Date.now();
    }
    slot.scheduledWaiting = false;
  };

  /**
   * 取消「提前预约」但尚未真正开始执行的握手。
   * 场景：任务在到点前被禁用/删除，推关方已 ACK 前我们撤掉请求，
   * 避免推关白等一整个超时周期。已 ACK 或已执行中的握手不动。
   */
  const releasePreemptHandshakes = (tokenIds) => {
    const handshakes = readHandshakes();
    let changed = false;
    (tokenIds || []).forEach((tokenId) => {
      const h = handshakes[tokenId];
      if (h && h.by === tabId && h.state === HANDSHAKE.REQUESTED) {
        delete handshakes[tokenId];
        changed = true;
        const slot = ensureSlot(tokenId);
        slot.scheduledWaiting = false;
        slot.updatedAt = Date.now();
      }
    });
    if (changed) writeHandshakes(handshakes);
    return changed;
  };

  /**
   * 请求方在执行任务期间定期续期握手，防止长任务超过 TTL 后
   * 推关方误判「已释放」而提前恢复、造成同一账号并发战斗。
   * 仅续期本标签页发起且仍未 released 的记录。
   */
  const renewHandshake = (tokenId) => {
    const handshakes = readHandshakes();
    const h = handshakes[tokenId];
    if (!h || h.by !== tabId || h.state === HANDSHAKE.RELEASED) return false;
    handshakes[tokenId] = {
      ...h,
      expiresAt: Date.now() + REQUEST_TTL,
    };
    writeHandshakes(handshakes);
    return true;
  };

  /**
   * 推关方：请求方是否已释放（released 状态，或请求已过期）。
   */
  const isReleased = (tokenId) => {
    const h = getHandshake(tokenId);
    if (!h) return true; // 过期/无记录视为已释放
    return h.state === HANDSHAKE.RELEASED;
  };

  // ---- 单标签页内的协调（原逻辑） ----

  /** 开启/关闭联动，并持久化 */
  const setEnabled = (value) => {
    enabled.value = Boolean(value);
    writeEnabled(enabled.value);
    if (!enabled.value) reset();
  };

  const isEnabled = () => enabled.value;

  /** 推关是否应该暂停循环（本地定时任务 / 其他标签页的请求） */
  const shouldPushPause = (tokenId) => {
    if (!enabled.value) return false;
    const slot = getSlot(tokenId);
    return (
      slot.scheduledWaiting ||
      slot.owner === OWNER.SCHEDULED ||
      hasIncomingRequest(tokenId)
    );
  };

  /** 推关开始占用账号。若定时任务已占用则拒绝。 */
  const acquireForPush = (tokenId) => {
    const slot = ensureSlot(tokenId);
    if (enabled.value && slot.owner === OWNER.SCHEDULED) return false;
    slot.owner = OWNER.PUSHING;
    slot.scheduledWaiting = false;
    slot.pushPaused = false;
    slot.updatedAt = Date.now();
    return true;
  };

  /**
   * 推关释放账号。PUSHING 正常释放；SCHEDULED（跨标签页让出中停止推关）
   * 也要清理，否则该标签页 owner 永远停在 SCHEDULED，账号再也无法启动。
   */
  const releaseFromPush = (tokenId) => {
    const slot = ensureSlot(tokenId);
    if (slot.owner === OWNER.PUSHING || slot.owner === OWNER.SCHEDULED) {
      slot.owner = OWNER.IDLE;
      slot.pushPaused = false;
      slot.updatedAt = Date.now();
    }
  };

  /**
   * 推关在战斗结算后检查：若需要让出，确认并返回 true。
   * 同时处理跨标签页 ACK：写 acked 通知请求方。
   */
  const pushYieldIfNeeded = (tokenId) => {
    const slot = ensureSlot(tokenId);
    const crossTab = hasIncomingRequest(tokenId);
    if (!slot.scheduledWaiting && !crossTab) return false;
    slot.pushPaused = true;
    slot.owner = OWNER.SCHEDULED;
    slot.scheduledWaiting = false;
    // 让出即确认：无论本地还是跨标签页，都把握手标记为 acked，
    // 否则发起方（pendingHandoff）会一直等不到确认。
    const handshakes = readHandshakes();
    const h = handshakes[tokenId];
    if (h && h.state === HANDSHAKE.REQUESTED) {
      handshakes[tokenId] = {
        ...h,
        state: HANDSHAKE.ACKED,
        ackBy: tabId,
        ackAt: Date.now(),
        expiresAt: Date.now() + REQUEST_TTL, // ACK 后重新计时
      };
      writeHandshakes(handshakes);
    }
    slot.updatedAt = Date.now();
    return true;
  };

  /**
   * 推关恢复：清掉暂停标记，重新接管账号。
   * 跨标签页场景下对方写 released 时本地 owner 仍是 scheduled，
   * 此时 isReleased 为 true，应允许恢复（单标签页则 owner 已被置 idle）。
   */
  const resumePush = (tokenId) => {
    const slot = ensureSlot(tokenId);
    if (slot.owner === OWNER.SCHEDULED && !isReleased(tokenId)) return false;
    slot.pushPaused = false;
    slot.owner = OWNER.PUSHING;
    slot.updatedAt = Date.now();
    return true;
  };

  /**
   * 请求方还需等待哪些账号 ACK（发起的请求还没收到对方确认）。
   * 未推关/无需让出的账号不会出现在这里。
   */
  const pendingHandoff = (tokenIds) =>
    tokenIds.filter((id) => {
      const h = getHandshake(id);
      // 本标签页发起且仍是 requested（对方未 ACK）
      if (h && h.by === tabId && h.state === HANDSHAKE.REQUESTED) return true;
      // 单标签页内的推关让出
      const slot = getSlot(id);
      return slot.scheduledWaiting && slot.owner === OWNER.PUSHING;
    });

  const pausedTokenIds = computed(() =>
    Object.keys(slots).filter((id) => slots[id].pushPaused),
  );

  const reset = () => {
    // 正在执行的定时任务不能被「关闭联动」抹掉，否则推关会误判账号已释放、
    // 与仍在运行的任务并发。只清理已经结束或从未 ACK 的记录。
    Object.keys(slots).forEach((id) => {
      if (slots[id]?.owner === OWNER.SCHEDULED) return;
      delete slots[id];
    });
    try {
      const handshakes = readHandshakes();
      let changed = false;
      Object.keys(handshakes).forEach((id) => {
        const h = handshakes[id];
        if (!h || h.by !== tabId) return;
        const active =
          h.state === HANDSHAKE.ACKED &&
          Number.isFinite(h.expiresAt) &&
          Date.now() < h.expiresAt;
        if (!active) {
          delete handshakes[id];
          changed = true;
        }
      });
      if (changed) writeHandshakes(handshakes);
    } catch {
      // ignore
    }
  };

  return {
    slots,
    OWNER,
    HANDSHAKE,
    enabled,
    tabId,
    pausedTokenIds,
    isEnabled,
    setEnabled,
    getSlot,
    getHandshake,
    shouldPushPause,
    acquireForPush,
    releaseFromPush,
    requestForScheduled,
    ackForPush,
    hasAck,
    hasIncomingRequest,
    isReleased,
    releasePreemptHandshakes,
    renewHandshake,
    claimPushing,
    unclaimPushing,
    hasPushClaim,
    releaseFromScheduled,
    pushYieldIfNeeded,
    resumePush,
    pendingHandoff,
    reset,
    dispose,
  };
});
