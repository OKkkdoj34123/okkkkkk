import assert from "node:assert/strict";
import { test } from "node:test";
import { createPinia, setActivePinia } from "pinia";
import { useGlobalTaskScheduler } from "../src/stores/globalTaskScheduler.js";

const setup = () => {
  setActivePinia(createPinia());
  return useGlobalTaskScheduler();
};

const at = (h, m) => new Date(2026, 11, 2, h, m, 0);

test("daily task matches only its exact HH:mm", () => {
  const s = setup();
  const task = { id: "t1", enabled: true, runType: "daily", runTime: "09:30" };
  assert.equal(s.shouldRunNow(task, at(9, 30)), true);
  assert.equal(s.shouldRunNow(task, at(9, 31)), false);
  assert.equal(s.shouldRunNow(task, at(10, 30)), false);
});

test("disabled task never runs", () => {
  const s = setup();
  const task = { id: "t1", enabled: false, runType: "daily", runTime: "09:30" };
  assert.equal(s.shouldRunNow(task, at(9, 30)), false);
});

test("cron task uses shared cron matcher", () => {
  const s = setup();
  const task = {
    id: "t2",
    enabled: true,
    runType: "cron",
    cronExpression: "30 9 * * *",
  };
  assert.equal(s.shouldRunNow(task, at(9, 30)), true);
  assert.equal(s.shouldRunNow(task, at(9, 31)), false);
});

test("invalid cron expression does not throw", () => {
  const s = setup();
  const task = {
    id: "t3",
    enabled: true,
    runType: "cron",
    cronExpression: "bad",
  };
  assert.doesNotThrow(() => s.shouldRunNow(task, at(9, 30)));
  assert.equal(s.shouldRunNow(task, at(9, 30)), false);
});

test("execution key dedupes within the same minute", () => {
  const s = setup();
  const task = { id: "t1" };
  const a = s.executionKey(task, at(9, 30));
  const b = s.executionKey(task, at(9, 30, 0));
  assert.equal(a, b);
  const c = s.executionKey(task, at(9, 31));
  assert.notEqual(a, c);
});

test("execution key differs across months for the same day/time", () => {
  const s = setup();
  const task = { id: "t1" };
  const jan = s.executionKey(task, new Date(2026, 0, 2, 10, 0, 0));
  const feb = s.executionKey(task, new Date(2026, 1, 2, 10, 0, 0));
  assert.notEqual(jan, feb, "cross-month same day/time must not be deduped");
});

test("registered trigger fires for due tasks only once per minute", () => {
  const s = setup();
  globalThis.localStorage = globalThis.localStorage || {
    _d: {},
    getItem(k) {
      return this._d[k] ?? null;
    },
    setItem(k, v) {
      this._d[k] = String(v);
    },
  };
  localStorage._d = {};
  localStorage.setItem(
    "scheduledTasks",
    JSON.stringify([
      { id: "t1", enabled: true, runType: "daily", runTime: "09:30" },
    ]),
  );
  let fired = 0;
  s.registerTrigger(() => {
    fired++;
  });
  const Now = globalThis.Date;
  globalThis.Date = class extends Now {
    constructor(...args) {
      super(...(args.length ? args : [2026, 11, 2, 9, 30, 0]));
    }
  };
  try {
    s.tick();
    s.tick();
    assert.equal(fired, 1, "second tick in same minute must be deduped");
  } finally {
    globalThis.Date = Now;
  }
});

test("secondsUntilNextRun for daily task", () => {
  const s = setup();
  const task = { id: "t1", enabled: true, runType: "daily", runTime: "10:00" };
  const remain = s.secondsUntilNextRun(task, new Date(2026, 11, 2, 9, 59, 30));
  assert.equal(remain, 30);
});

test("shouldPreempt enters window defined by leadSeconds", () => {
  const s = setup();
  const task = {
    id: "t1",
    enabled: true,
    runType: "daily",
    runTime: "10:00",
    leadSeconds: 60,
  };
  assert.equal(
    s.shouldPreempt(task, new Date(2026, 11, 2, 9, 59, 30)),
    true,
    "30s before => preempt",
  );
  assert.equal(
    s.shouldPreempt(task, new Date(2026, 11, 2, 9, 58, 0)),
    false,
    "120s before => too early",
  );
  assert.equal(
    s.shouldPreempt(task, new Date(2026, 11, 2, 10, 0, 0)),
    false,
    "at run time => not preempt",
  );
});

test("shouldPreempt disabled when leadSeconds is 0", () => {
  const s = setup();
  const task = {
    id: "t1",
    enabled: true,
    runType: "daily",
    runTime: "10:00",
    leadSeconds: 0,
  };
  assert.equal(s.shouldPreempt(task, new Date(2026, 11, 2, 9, 59, 30)), false);
});
