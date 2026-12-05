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

test("registered trigger fires for due tasks only once per minute", async () => {
  const s = setup();
  globalThis.localStorage = globalThis.localStorage || {
    _d: {},
    getItem(k) {
      return this._d[k] ?? null;
    },
    setItem(k, v) {
      this._d[k] = String(v);
    },
    removeItem(k) {
      delete this._d[k];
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
    await s.tick();
    await s.tick();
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

const ensureStorage = () => {
  globalThis.localStorage = globalThis.localStorage || {
    _d: {},
    getItem(k) {
      return this._d[k] ?? null;
    },
    setItem(k, v) {
      this._d[k] = String(v);
    },
    removeItem(k) {
      delete this._d[k];
    },
  };
  localStorage._d = {};
};

test("task lease allows only one tab to run the same task", async () => {
  ensureStorage();
  const first = setup();
  const second = setup();

  assert.equal(await first.acquireTaskLease("shared", "key-a"), true);
  assert.equal(
    await second.acquireTaskLease("shared", "key-b"),
    false,
    "second tab must back off while lease is held",
  );
  assert.equal(first.renewTaskLease("shared"), true);
  assert.equal(first.releaseTaskLease("shared"), true);
  assert.equal(await second.acquireTaskLease("shared", "key-b"), true);
});

test("task lease blocks cross-tab manual execution", async () => {
  ensureStorage();
  const first = setup();
  const second = setup();

  assert.equal(await first.acquireTaskLease("shared", "key-a"), true);
  assert.equal(
    second.isTaskLeasedByOther("shared"),
    true,
    "other tab must see the lease and refuse to enqueue",
  );
  assert.equal(
    first.isTaskLeasedByOther("shared"),
    false,
    "lease owner must not block itself",
  );
});

test("preempt stays active after the due minute until task ends", async () => {
  ensureStorage();
  const s = setup();
  const task = {
    id: "preempt-active",
    enabled: true,
    runType: "daily",
    runTime: "10:00",
    leadSeconds: 60,
    selectedTokens: ["account-a"],
    name: "长任务",
  };
  localStorage.setItem("scheduledTasks", JSON.stringify([task]));

  let canceled = 0;
  s.registerPreempt(() => {});
  s.registerPreemptCancel(() => {
    canceled++;
  });

  const Now = globalThis.Date;
  globalThis.Date = class extends Now {
    constructor(...args) {
      super(...(args.length ? args : [2026, 11, 2, 9, 59, 30]));
    }
  };
  try {
    await s.tick();
    // 到点后预约窗口关闭，但任务可能刚开始执行，撤销会让推关提前恢复
    globalThis.Date = class extends Now {
      constructor(...args) {
        super(...(args.length ? args : [2026, 11, 2, 10, 0, 0]));
      }
    };
    await s.tick();
    assert.equal(canceled, 0, "due minute must not cancel an active preempt");

    // 任务正常结束后由 runtime 清理，不应触发取消回调
    s.clearPreemptRecords(task.id);
    await s.tick();
    assert.equal(canceled, 0, "normal cleanup must not cancel handshake");

    // 任务被禁用后才真正撤销
    localStorage.setItem(
      "scheduledTasks",
      JSON.stringify([{ ...task, enabled: false }]),
    );
    await s.tick();
    assert.equal(canceled, 0, "already-cleared record has nothing to cancel");
  } finally {
    globalThis.Date = Now;
  }
});

test("stale preempt request is canceled when task disappears", async () => {
  ensureStorage();
  const s = setup();
  const task = {
    id: "preempt-task",
    enabled: true,
    runType: "daily",
    runTime: "10:00",
    leadSeconds: 60,
    selectedTokens: ["account-a"],
    name: "测试预约",
  };
  localStorage.setItem("scheduledTasks", JSON.stringify([task]));

  let preempted = 0;
  let canceled = 0;
  s.registerPreempt(() => {
    preempted++;
  });
  s.registerPreemptCancel((record) => {
    canceled++;
    assert.deepEqual(record.selectedTokens, ["account-a"]);
  });

  const Now = globalThis.Date;
  globalThis.Date = class extends Now {
    constructor(...args) {
      super(...(args.length ? args : [2026, 11, 2, 9, 59, 30]));
    }
  };
  try {
    await s.tick();
    assert.equal(preempted, 1);
    localStorage.setItem(
      "scheduledTasks",
      JSON.stringify([{ ...task, enabled: false }]),
    );
    await s.tick();
    assert.equal(canceled, 1, "disabled task must release its preempt request");
  } finally {
    globalThis.Date = Now;
  }
});
