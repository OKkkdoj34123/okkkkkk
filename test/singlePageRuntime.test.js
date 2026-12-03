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
