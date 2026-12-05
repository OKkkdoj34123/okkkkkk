import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (relative) =>
  await readFile(new URL(relative, import.meta.url), "utf8");

test("batch page does not register scheduler trigger (runtime owns it)", async () => {
  const source = await read("../src/views/BatchDailyTasks.vue");
  // 批量页不应再直接向全局调度器注册 trigger —— 由 batchTaskRuntime 统一注册，
  // 否则直接打开推关页时无人注册，定时任务静默空转。
  const calls = [...source.matchAll(/globalTaskScheduler\.registerTrigger/g)];
  assert.equal(calls.length, 0, "BatchDailyTasks must not registerTrigger");
});

test("app bootstraps the headless runtime before starting scheduler", async () => {
  const source = await read("../src/App.vue");
  assert.ok(
    /\bbatchTaskRuntime\s*\.bootstrap/.test(source),
    "App must bootstrap batchTaskRuntime",
  );
  const bootAt = source.indexOf("batchTaskRuntime");
  const startAt = source.indexOf("globalTaskScheduler.start");
  assert.ok(
    bootAt > 0 && startAt > bootAt,
    "bootstrap must precede scheduler start",
  );
});

test("runtime reuses shared connection queue and task factories", async () => {
  const source = await read("../src/stores/batchTaskRuntime.js");
  assert.ok(
    source.includes("createConnectionManager"),
    "uses shared connection manager",
  );
  assert.ok(
    source.includes("connectionQueue"),
    "uses module-level connection queue",
  );
  assert.ok(
    source.includes("createTasksHangUp"),
    "reuses existing task factories",
  );
  assert.ok(source.includes("registerTrigger"), "registers the single trigger");
});

test("task coordinator claims push account for cross-tab handoff", async () => {
  const source = await read("../src/stores/taskCoordinator.js");
  assert.ok(source.includes("claimPushing"), "must expose push claim");
  assert.ok(source.includes("ackForPush"), "must expose ACK write");
  assert.ok(source.includes("HANDSHAKE"), "must use handshake protocol");
});

test("releaseConnection guards against releasing an owner that was never acquired", async () => {
  const source = await read("../src/stores/tokenStore.ts");
  // 必须存在「该 owner 从未 acquire 则不关连接」的守卫，
  // 否则定时任务 finally 释放已删除账号时会误关别人的连接。
  assert.ok(
    source.includes("if (!refs.includes(owner)) return false"),
    "releaseConnection must no-op when owner not held",
  );
});

test("scheduler starts only after successful runtime bootstrap", async () => {
  const source = await read("../src/App.vue");
  assert.ok(
    source.includes(".bootstrap()") && source.includes(".then("),
    "bootstrap must gate scheduler start via then (not finally)",
  );
});

test("manual batch and scheduled tasks share one serial queue", async () => {
  const page = await read("../src/views/BatchDailyTasks.vue");
  const runtime = await read("../src/stores/batchTaskRuntime.js");
  assert.ok(page.includes("sharedTaskQueue"), "page uses the shared queue");
  assert.ok(
    !/new ScheduledTaskQueue\(/.test(page),
    "page must not create a second queue",
  );
  assert.ok(runtime.includes("sharedTaskQueue"), "runtime uses the same queue");
  assert.ok(
    runtime.includes("syncBatchSettings"),
    "runtime accepts config changes after bootstrap",
  );
});

test("manual connection retries match the background policy", async () => {
  const page = await read("../src/views/BatchDailyTasks.vue");
  assert.ok(
    /attempt <= maxRetries/.test(page),
    "manual path must do initial try plus maxRetries retries",
  );
  assert.ok(
    /waitForConnectionSlot = async \(timeout = 60000\)/.test(page),
    "slot wait must have a 60s timeout",
  );
});

test("active connection lease is refreshed while connected", async () => {
  const source = await read("../src/stores/tokenStore.ts");
  assert.ok(
    /updateCrossTabConnectionState\(tokenId, "connected"\)/.test(source),
    "keepalive must refresh the cross-tab lease",
  );
});

test("log center survives refresh and syncs across tabs", async () => {
  const source = await read("../src/stores/sharedLogCenter.js");
  assert.ok(
    source.includes('STORAGE_KEY = "sharedLogCenterLogs"'),
    "logs must be persisted",
  );
  assert.ok(
    source.includes('addEventListener("storage"'),
    "logs must sync across tabs",
  );
});

test("weird tower hours use one shared rule", async () => {
  const manager = await read("../src/utils/batch/connectionManager.js");
  const page = await read("../src/views/BatchDailyTasks.vue");
  assert.ok(
    /day === 5 && hour < 12/.test(manager),
    "shared rule must include Friday noon cutoff",
  );
  assert.ok(
    /getActivityStatus\(\)\.isWeirdTowerActivityOpen/.test(page),
    "page must stop using a separate rule",
  );
});

test("battle version retry and fast-loss circuit are present", async () => {
  const source = await read("../src/views/PushingLevels.vue");
  assert.ok(
    /initializeBattleData\(tokenId, tokenName, 2\)/.test(source),
    "missing battleVersion is re-fetched before each battle",
  );
  assert.ok(
    source.includes("applyFastLossCircuit"),
    "rapid consecutive losses must trigger a reconnect",
  );
});

test("re-import keeps server when file metadata is missing", async () => {
  const source = await read("../src/views/TokenImport/SingleBinTokenForm.vue");
  assert.ok(
    source.includes("parsedServer || existingToken?.server"),
    "empty parsed server must not overwrite the existing account",
  );
});
