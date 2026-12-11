/**
 * 玄武赐福（通行证活动）批量任务
 * 顺序执行：任务领取 -> 通行证奖励 -> 免费珍宝 -> 点卯 -> 抽奖10次（每次领累计奖，券不足则补给重试）-> 抽奖后二次领取
 * 点卯和任务都会产出抽奖券，先领再抽，避免券发下来时抽奖已经结束
 */

import { getXuanwuActBase } from "@/utils/towerActId";

// 活动ID后缀（前缀为当天日期 YYMMDD）
const WAR_ORDER_SUFFIX = "1";
const SIGN_SUFFIX = "5";
const GOODS_SUFFIX = "41";

// 抽奖次数：与对方实现一致，单账号连续抽奖10次
const DRAW_TIMES = 10;

// 累计抽奖奖励起始ID（当服务器未返回已领取记录时使用）
const LOTTERY_CUMULATIVE_START_ID = 1;

// 抽奖券不足时，最多重新领取任务补给几次
const MAX_LOTTERY_RESCUE_ROUNDS = 2;

// 通行证奖励领取最大轮数
const MAX_REWARD_ROUNDS = 10;

// 点卯补领天数（patchDay 0-6）
const SIGN_MAX_DAY = 6;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const formatReward = (reward = []) =>
  reward
    .map((r) => {
      if (r.type === 2) return `金砖x${r.value}`;
      if (r.type === 3) return `道具${r.itemId}x${r.value}`;
      return `类型${r.type}x${r.value}`;
    })
    .join(", ");

/**
 * 创建玄武赐福批量任务执行器
 * @param {object} deps - 依赖项
 * @returns {object} 任务函数集合
 */
export function createTasksXuanwuBlessing(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
    delayConfig,
  } = deps;

  const commandDelay = delayConfig?.command || delayConfig?.action || 300;

  const log = (msg, type = "info") =>
    addLog({ time: new Date().toLocaleTimeString(), message: msg, type });

  /** 拉取通行证活动信息 */
  const fetchWarOrder = async (tokenId, actId) => {
    try {
      const res = await tokenStore.sendMessageWithPromise(
        tokenId,
        "activity_warorderget",
        { actId },
        8000,
      );
      return res?.activity?.warOrderActivityInfo?.[actId] || null;
    } catch {
      return null;
    }
  };

  /** 解析当前活动ID：先用日期推导，取不到再逐天回退探测 */
  const resolveWarOrder = async (tokenId) => {
    const candidates = [];
    const now = new Date();
    for (let i = 0; i < 7; i++) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      candidates.push(Number(getXuanwuActBase(date) + WAR_ORDER_SUFFIX));
    }

    for (const actId of candidates) {
      const info = await fetchWarOrder(tokenId, actId);
      if (info) return { actId, info };
    }

    return null;
  };

  /** 领取通行证任务（每日/每周/本期），返回领取/跳过数 */
  const claimTasks = async (tokenId, actId, info, tokenName) => {
    const complete = info?.complete || {};
    const claimedMap = info?.taskClaimed || {};
    let claimed = 0;
    let skipped = 0;

    for (const [missionIdStr, progress] of Object.entries(complete)) {
      if (shouldStop.value) break;
      if (claimedMap[missionIdStr] === true) continue;
      if (!(progress > 0)) continue;

      try {
        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_warordertaskclaim",
          { actId, missionId: Number(missionIdStr) },
          8000,
        );
        const latest =
          res?.activity?.warOrderActivityInfo?.[actId]?.taskClaimed;
        if (latest) Object.assign(claimedMap, latest);

        if (res?.reward?.length) {
          log(
            `${tokenName} 任务${missionIdStr}领取: ${formatReward(res.reward)}`,
            "success",
          );
          claimed++;
        } else {
          skipped++;
        }
      } catch {
        skipped++;
      }
      await delay(commandDelay);
    }

    if (claimed > 0 || skipped > 0) {
      log(
        `${tokenName} 通行证任务: 领取 ${claimed}, 跳过 ${skipped}`,
        claimed > 0 ? "success" : "info",
      );
    }
    return { claimed, skipped };
  };

  /** 通行证奖励领取（可能产出抽奖券），返回领取轮数 */
  const claimPassRewards = async (tokenId, actId, tokenName) => {
    let rounds = 0;
    for (let round = 0; round < MAX_REWARD_ROUNDS; round++) {
      if (shouldStop.value) break;
      try {
        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_warorderrewardclaim",
          { actId },
          8000,
        );
        if (!res?.reward?.length) break;
        log(
          `${tokenName} 通行证奖励领取: ${formatReward(res.reward)}`,
          "success",
        );
        rounds++;
      } catch {
        // 已无可领取奖励
        break;
      }
      await delay(commandDelay);
    }
    if (rounds > 0) {
      log(`${tokenName} 通行证奖励: 领取 ${rounds} 次`, "success");
    }
    return rounds;
  };

  /** 免费珍宝购买（产出抽奖券） */
  const buyFreeGoods = async (tokenId, goodsId, tokenName) => {
    try {
      const res = await tokenStore.sendMessageWithPromise(
        tokenId,
        "activity_commonbuygoods",
        { goodsId },
        8000,
      );
      log(
        `${tokenName} 免费珍宝购买成功${res?.reward?.length ? `: ${formatReward(res.reward)}` : ""}`,
        "success",
      );
      return true;
    } catch {
      log(`${tokenName} 免费珍宝今日已购买或不可购买`);
      return false;
    }
  };

  /** 计算下一个可领取的累计抽奖奖励ID */
  const resolveNextCumulativeId = async (tokenId) => {
    try {
      const res = await tokenStore.sendMessageWithPromise(
        tokenId,
        "activity_getlotteryinfo",
        {},
        8000,
      );
      const claimedMap = res?.lotteryInfo?.cumulativeClaimedMap || {};
      const claimedIds = Object.keys(claimedMap)
        .map(Number)
        .filter((id) => Number.isFinite(id));
      return claimedIds.length
        ? Math.max(...claimedIds) + 1
        : LOTTERY_CUMULATIVE_START_ID;
    } catch {
      return LOTTERY_CUMULATIVE_START_ID;
    }
  };

  /** 领取累计抽奖奖励，成功返回 true */
  const claimLotteryCumulative = async (tokenId, id, tokenName) => {
    try {
      const res = await tokenStore.sendMessageWithPromise(
        tokenId,
        "activity_claimlotterycumulative",
        { id },
        8000,
      );
      log(
        `${tokenName} 累计抽奖${id}领取: ${formatReward(res?.reward || []) || "无奖励"}`,
        "success",
      );
      return true;
    } catch {
      return false;
    }
  };

  /** 判断是否是抽奖券不足类错误 */
  const isTicketShortage = (error) => {
    const text = error?.message || "";
    return (
      text.includes("400000") ||
      text.includes("物品不存在") ||
      text.includes("400010") ||
      text.includes("物品数量不足")
    );
  };

  /** 抽奖券不足时，重新拉取并领取任务和通行证奖励补给 */
  const refuelLotteryTickets = async (tokenId, actId, tokenName) => {
    const latestInfo = await fetchWarOrder(tokenId, actId);
    if (!latestInfo) return false;

    const extra = await claimTasks(tokenId, actId, latestInfo, tokenName);
    const extraPass = await claimPassRewards(tokenId, actId, tokenName);
    return extra.claimed > 0 || extraPass > 0;
  };

  /** 抽奖（10次，券不足时补给重试，每次领累计奖） */
  const doLottery = async (tokenId, actId, tokenName) => {
    let currentId = await resolveNextCumulativeId(tokenId);
    let count = 0;
    let rescueRounds = 0;

    for (let i = 0; i < DRAW_TIMES; i++) {
      if (shouldStop.value) break;
      try {
        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_lottery",
          { times: 1 },
          8000,
        );
        log(
          `${tokenName} 抽奖第${i + 1}次: ${formatReward(res?.reward || []) || "无奖励"}`,
          "success",
        );
        count++;
        if (await claimLotteryCumulative(tokenId, currentId, tokenName)) {
          currentId += 1;
        }
      } catch (error) {
        if (
          isTicketShortage(error) &&
          rescueRounds < MAX_LOTTERY_RESCUE_ROUNDS
        ) {
          rescueRounds++;
          log(
            `${tokenName} 抽奖券不足，重新领取任务补给（第${rescueRounds}次）`,
            "warning",
          );
          const refilled = await refuelLotteryTickets(
            tokenId,
            actId,
            tokenName,
          );
          await delay(commandDelay);
          if (refilled) {
            i -= 1;
            continue;
          }
        }
        log(`${tokenName} 抽奖失败: ${error.message || "未知错误"}`, "warning");
        break;
      }
      await delay(commandDelay);
    }

    if (count < DRAW_TIMES && !shouldStop.value) {
      log(
        `${tokenName} 抽奖结束: ${count}/${DRAW_TIMES}，抽奖券不足或不可继续`,
        "warning",
      );
    }
    return count;
  };

  /** 玄武点卯（patchDay 0-6 补领） */
  const claimSign = async (tokenId, signActivityId, tokenName) => {
    let claimed = 0;
    let skipped = 0;
    for (let patchDay = 0; patchDay <= SIGN_MAX_DAY; patchDay++) {
      if (shouldStop.value) break;
      try {
        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "activity_claimsignreward",
          { activityId: signActivityId, patchDay },
          8000,
        );
        if (res?.reward?.length) {
          log(
            `${tokenName} 点卯第${patchDay + 1}天领取: ${formatReward(res.reward)}`,
            "success",
          );
          claimed++;
        } else {
          skipped++;
        }
      } catch {
        skipped++;
      }
      await delay(commandDelay);
    }
    log(
      `${tokenName} 玄武点卯: 领取 ${claimed} 天, 跳过 ${skipped} 天`,
      claimed > 0 ? "success" : "info",
    );
    return claimed;
  };

  /** 批量执行玄武赐福 */
  const batchXuanwuBlessing = async () => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      let ownsSlot = false;
      const token = tokens.value.find((t) => t.id === tokenId);
      try {
        log(`=== 开始玄武赐福: ${token.name} ===`);
        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });
        if (shouldStop.value) return;

        const resolved = await resolveWarOrder(tokenId);
        if (!resolved) {
          throw new Error("未找到玄武赐福活动，请确认活动是否开启");
        }
        const { actId, info } = resolved;
        const base = String(actId).slice(0, 6);
        const signActivityId = Number(base + SIGN_SUFFIX);
        const goodsId = Number(base + GOODS_SUFFIX);

        // 1. 先领一轮任务 + 通行证奖励，同时攒抽奖券
        const first = await claimTasks(tokenId, actId, info, token.name);
        let passRewards = await claimPassRewards(tokenId, actId, token.name);

        // 2. 免费珍宝购买（产出抽奖券）
        await buyFreeGoods(tokenId, goodsId, token.name);
        await delay(commandDelay);

        // 3. 点卯补领：先领再抽，避免抽奖券在抽奖结束后才发下来
        const signCnt = await claimSign(tokenId, signActivityId, token.name);
        await delay(commandDelay);

        // 4. 抽奖（券不足时重新领任务补给再抽，会推进"抽奖X次"类任务进度）
        const lotteryCnt = await doLottery(tokenId, actId, token.name);

        // 5. 抽奖后重新拉取，领取新完成的任务
        let secondClaimed = 0;
        if (lotteryCnt > 0 || signCnt > 0) {
          const latestInfo = await fetchWarOrder(tokenId, actId);
          if (latestInfo) {
            const second = await claimTasks(
              tokenId,
              actId,
              latestInfo,
              token.name,
            );
            secondClaimed = second.claimed;
            if (secondClaimed > 0) {
              passRewards += await claimPassRewards(tokenId, actId, token.name);
            }
          }
        }

        log(
          `${token.name} 玄武赐福完成: 任务${first.claimed + secondClaimed}, 通行证奖励${passRewards}, 点卯${signCnt}, 抽奖${lotteryCnt}`,
          "success",
        );

        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        log(
          `${token.name} 玄武赐福失败: ${error.message || "未知错误"}`,
          "error",
        );
      } finally {
        if (ownsSlot) {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        }
        log(`${token.name} 连接已关闭`);
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量玄武赐福结束");
  };

  return {
    batchXuanwuBlessing,
  };
}
