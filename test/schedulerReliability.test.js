import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createPinia, setActivePinia } from "pinia";
import { useGlobalTaskScheduler } from "../src/stores/globalTaskScheduler.js";
import { ScheduledTaskQueue } from "../src/utils/scheduledTaskQueue.js";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

/** 轻量 localStorage，支持 clearPreemptRecords 需要的 key()/length */
const createStorage = () => {
  const data = new Map();
  return {
    data,
    get length() {
      return data.size;
    },
    key(i) {
      return [...data.keys()][i] ?? null;
    },
    getItem(k) {
      return data.has(k) ? data.get(k) : null;
    },
    setItem(k, v) {
      data.set(k, String(v));
    },
    removeItem(k) {
      data.delete(k);
    },
    clear() {
      data.clear();
    },
  };
};

const setup = () => {
  const storage = createStorage();
  globalThis.localStorage = storage;
  globalThis.sessionStorage = storage;
  setActivePinia(createPinia());
  return { s: useGlobalTaskScheduler(), storage };
};

const freezeDate = (h, m) => {
  const Now = globalThis.Date;
  globalThis.Date = class extends Now {
    constructor(...args) {
      super(...(args.length ? args : [2026, 11, 5, h, m, 0]));
    }
  };
  return () => {
    globalThis.Date = Now;
  };
};

// ---- P0-1：同 id 任务仍在执行/排队时，不得回滚租约与去重标记 ----

test("in-flight enqueue rejection keeps lease and execution marker", async () => {
  const { s, storage } = setup();
  storage.setItem(
    "scheduledTasks",
    JSON.stringify([
      {
        id: "cron-task",
        name: "高频任务",
        enabled: true,
        runType: "cron",
        cronExpression: "* * * * *",
      },
    ]),
  );
  s.registerTrigger(() => ({
    enqueued: false,
    reason: "任务正在执行中",
    reasonCode: "running",
  }));

  const restore1 = freezeDate(10, 0);
  try {
    await s.tick();
    assert.ok(storage.getItem("scheduledTaskLease_cron-task"));
    assert.ok(storage.getItem("lastTaskExecution_cron-task"));
  } finally {
    restore1();
  }

  const restore2 = freezeDate(10, 1);
  try {
    await s.tick();
    assert.ok(
      storage.getItem("scheduledTaskLease_cron-task"),
      "lease must survive a second tick while task is still running",
    );
    assert.ok(
      storage.getItem("lastTaskExecution_cron-task"),
      "dedupe marker must not be rolled back for an in-flight task",
    );
  } finally {
    restore2();
  }
});

test("genuine enqueue failure rolls back lease and marker", async () => {
  const { s, storage } = setup();
  storage.setItem(
    "scheduledTasks",
    JSON.stringify([
      {
        id: "bad-task",
        enabled: true,
        runType: "cron",
        cronExpression: "* * * * *",
      },
    ]),
  );
  s.registerTrigger(() => ({
    enqueued: false,
    reason: "任务缺少 id",
    reasonCode: "invalid",
  }));
  const restore = freezeDate(10, 0);
  try {
    await s.tick();
    assert.equal(storage.getItem("scheduledTaskLease_bad-task"), null);
    assert.equal(storage.getItem("lastTaskExecution_bad-task"), null);
  } finally {
    restore();
  }
});

// ---- P0-2 / P1-4：队列清理与排队超时 ----

test("clear invokes onDrop so discarded tasks release their lease", () => {
  const q = new ScheduledTaskQueue(async () => {});
  let dropped = 0;
  q.enqueue({
    id: "a",
    run: async () => {},
    onDrop: () => {
      dropped++;
    },
  });
  q.enqueue({
    id: "b",
    run: async () => {},
    onDrop: () => {
      dropped++;
    },
  });
  assert.equal(q.clear(), 2);
  assert.equal(dropped, 2, "every discarded task must be notified");
});

test("queued task exceeding max wait is dropped without running", async () => {
  const q = new ScheduledTaskQueue(async (task) => task.run(), {
    maxQueueWaitMs: 10,
  });
  let executed = 0;
  let dropped = 0;
  q.enqueue({
    id: "slow",
    run: async () => {
      executed++;
      await new Promise((r) => setTimeout(r, 100));
    },
  });
  q.enqueue({
    id: "expired",
    run: async () => {
      executed++;
    },
    onDrop: () => {
      dropped++;
    },
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(executed, 1, "expired queued task must never run");
  assert.equal(dropped, 1, "expired queued task must be cleaned up");
});

// ---- P1-1：错过计划分钟后的补跑 ----

test("findMissedRun returns the most recent missed slot in grace window", () => {
  const { s, storage } = setup();
  const task = {
    id: "daily-task",
    enabled: true,
    runType: "daily",
    runTime: "10:00",
  };
  storage.setItem(
    "lastTaskFireAt_daily-task",
    String(new Date(2026, 11, 4, 10, 0, 0).getTime()),
  );
  const missed = s.findMissedRun(task, new Date(2026, 11, 5, 10, 35, 0));
  assert.ok(missed, "missed 10:00 should be found at 10:35");
  assert.equal(missed.getHours(), 10);
  assert.equal(missed.getMinutes(), 0);
  assert.equal(
    s.findMissedRun(task, new Date(2026, 11, 5, 9, 0, 0)),
    null,
    "no missed slot before today's run time",
  );
});

test("tasks never fired before are not backfilled", () => {
  const { s } = setup();
  const task = {
    id: "new-task",
    enabled: true,
    runType: "daily",
    runTime: "10:00",
  };
  assert.equal(s.findMissedRun(task, new Date(2026, 11, 5, 10, 35, 0)), null);
});

// ---- P1-2：失败回滚去重标记，且重试有上限 ----

test("noteTaskFailure clears marker up to the retry limit", () => {
  const { s, storage } = setup();
  storage.setItem("lastTaskExecution_t", "marker");
  s.noteTaskFailure("t");
  assert.equal(storage.getItem("lastTaskExecution_t"), null);
  assert.equal(storage.getItem("taskRetry_t"), "1");
  s.noteTaskFailure("t");
  assert.equal(storage.getItem("taskRetry_t"), "2");
  s.noteTaskFailure("t");
  assert.equal(storage.getItem("taskRetry_t"), "3");
  storage.setItem("lastTaskExecution_t", "marker");
  s.noteTaskFailure("t");
  assert.equal(
    storage.getItem("lastTaskExecution_t"),
    "marker",
    "after retry limit, marker must stay to stop infinite retries",
  );
  s.clearTaskFailure("t");
  assert.equal(storage.getItem("taskRetry_t"), null);
});

// ---- P2-4：跨标签预约记录由执行方统一清理 ----

test("clearPreemptRecords removes records written by another tab", () => {
  const { s, storage } = setup();
  storage.setItem(
    "preempt_key",
    JSON.stringify({ taskId: "t1", selectedTokens: ["a"], at: Date.now() }),
  );
  storage.setItem(
    "preempt_other",
    JSON.stringify({ taskId: "t2", selectedTokens: ["b"], at: Date.now() }),
  );
  s.clearPreemptRecords("t1");
  assert.equal(storage.getItem("preempt_key"), null);
  assert.ok(storage.getItem("preempt_other"), "other tasks must be untouched");
});

// ---- 静态回归：失败重试与配置合并的实现仍在 ----

test("scheduled task save merges by id and clears stale marker", async () => {
  const src = await read("../src/views/BatchDailyTasks.vue");
  assert.ok(
    src.includes("merged.set(task.id, task)"),
    "cross-tab save must merge by task id",
  );
  assert.ok(
    src.includes("clearExecutionMarker(taskData.id)"),
    "editing a task must clear its stale dedupe marker",
  );
});

test("runtime bootstrap retries before giving up", async () => {
  const src = await read("../src/App.vue");
  assert.ok(
    src.includes("bootstrapWithRetry") && src.includes("attempt < 2"),
    "bootstrap failure must be retried instead of silently disabling scheduler",
  );
});
