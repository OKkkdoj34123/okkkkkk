import assert from "node:assert/strict";
import { test } from "node:test";
import { createPinia, setActivePinia } from "pinia";
import {
  LOG_SOURCE,
  useSharedLogCenter,
} from "../src/stores/sharedLogCenter.js";

const setup = () => {
  setActivePinia(createPinia());
  return useSharedLogCenter();
};

test("appends logs with source and unified fields", () => {
  const c = setup();
  c.append({ source: LOG_SOURCE.PUSH, msg: "推关胜利", tokenName: "账号A" });
  c.append({ source: LOG_SOURCE.BATCH, message: "日常完成" });
  c.append({ source: LOG_SOURCE.RUNTIME, msg: "后台任务开始" });
  assert.equal(c.logs.length, 3);
  assert.equal(c.logs[0].source, "push");
  assert.equal(c.logs[0].message, "推关胜利", "msg 兼容到 message");
  assert.equal(c.logs[1].msg, "日常完成", "message 兼容到 msg");
});

test("bySource filters correctly and all returns everything", () => {
  const c = setup();
  c.append({ source: LOG_SOURCE.PUSH, msg: "p" });
  c.append({ source: LOG_SOURCE.RUNTIME, msg: "r" });
  assert.equal(c.bySource("all").length, 2);
  assert.equal(c.bySource(LOG_SOURCE.PUSH).length, 1);
  assert.equal(c.bySource(LOG_SOURCE.PUSH)[0].msg, "p");
  assert.equal(c.bySource(LOG_SOURCE.BATCH).length, 0);
});

test("clear by source keeps other sources", () => {
  const c = setup();
  c.append({ source: LOG_SOURCE.PUSH, msg: "p" });
  c.append({ source: LOG_SOURCE.BATCH, msg: "b" });
  c.append({ source: LOG_SOURCE.RUNTIME, msg: "r" });
  c.clear(LOG_SOURCE.BATCH);
  assert.equal(c.logs.length, 2);
  assert.equal(c.bySource(LOG_SOURCE.BATCH).length, 0);
  c.clear("all");
  assert.equal(c.logs.length, 0);
});

test("entries get increasing ids and a time", () => {
  const c = setup();
  c.append({ source: LOG_SOURCE.PUSH, msg: "a" });
  c.append({ source: LOG_SOURCE.PUSH, msg: "b" });
  assert.ok(c.logs[0].id < c.logs[1].id);
  assert.ok(c.logs[0].time);
});

test("appendMany handles batch writes", () => {
  const c = setup();
  c.appendMany([
    { source: LOG_SOURCE.RUNTIME, msg: "x" },
    { source: LOG_SOURCE.RUNTIME, msg: "y" },
  ]);
  assert.equal(c.logs.length, 2);
});
