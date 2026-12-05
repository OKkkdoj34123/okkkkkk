import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const engineSource = await readFile(
  path.join(root, "src", "stores", "batchTaskRuntime.js"),
  "utf8",
);
const pageSource = await readFile(
  path.join(root, "src", "views", "BatchDailyTasks.vue"),
  "utf8",
);

test("engine resolves scheduled tasks with Object.hasOwn only", () => {
  assert.ok(
    /Object\.hasOwn\(taskRegistry, name\)/.test(engineSource),
    "task lookup must not resolve inherited properties",
  );
});

test("page no longer owns a second scheduled task executor", () => {
  assert.ok(
    !/const executeScheduledTask\s*=/.test(pageSource),
    "page must delegate scheduled task execution to the headless engine",
  );
  assert.ok(
    /batchTaskRuntime\.enqueueScheduledTask\(task\)/.test(pageSource),
    "manual execute must enqueue into the shared engine queue",
  );
});

test("headless engine registry covers every configured scheduled task", async () => {
  const names = new Set();
  const dir = path.join(root, "src", "utils", "batch");
  for (const file of await readdir(dir)) {
    if (!file.startsWith("tasks") || !file.endsWith(".js")) continue;
    const source = await readFile(path.join(dir, file), "utf8");
    const start = source.lastIndexOf("return {");
    if (start < 0) continue;
    const block = source.slice(start, source.indexOf("};", start));
    for (const match of block.matchAll(/([a-z]\w*)\s*[,:]/gi)) {
      names.add(match[1]);
    }
  }

  // 与历史 getScheduledTask 白名单保持一致的任务名（startBatch 在引擎中显式定义）
  const required = [
    "claimHangUpRewards",
    "batchAddHangUpTime",
    "resetBottles",
    "batchlingguanzi",
    "climbTower",
    "climbWeirdTower",
    "batchStudy",
    "batchOpenBox",
    "batchOpenBoxByPoints",
    "batchClaimBoxPointReward",
    "batchFish",
    "batchRecruit",
    "batchRedeemCodes",
    "batchbaoku13",
    "batchbaoku45",
    "batchmengjing",
    "batchclubsign",
    "batchCampChallenge",
    "batchCampChallengePet",
    "batchCampChallengeSmart",
    "batchCampClaimTasks",
    "batchApplyLegion",
    "batcharenafight",
    "batchTopUpFish",
    "batchTopUpArena",
    "batchClaimFreeEnergy",
    "skinChallenge",
    "legion_storebuygoods",
    "store_syncpurchaseconfig",
    "store_purchase",
    "collection_claimfreereward",
    "batchLegacyClaim",
    "batchLegacyGiftSendEnhanced",
    "batchUseItems",
    "batchMergeItems",
    "batchClaimPeachTasks",
    "batchGenieSweep",
    "batchBuyDreamItems",
    "batchXuanwuBlessing",
  ];
  const missing = required.filter((name) => !names.has(name));
  assert.deepEqual(
    missing,
    [],
    `engine registry must cover all scheduled task names, missing: ${missing.join(", ")}`,
  );
});
