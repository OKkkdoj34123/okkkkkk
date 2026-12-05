import assert from "node:assert/strict";
import { test } from "node:test";
import { createPinia, setActivePinia } from "pinia";
import {
  HANDOFF_TIMEOUT_MS,
  HANDSHAKE,
  OWNER,
  PUSH_HANDOFF_TIMEOUT_MS,
  REQUEST_TTL,
  useTaskCoordinator,
} from "../src/stores/taskCoordinator.js";
import { DEFAULT_TASK_TIMEOUT_MS } from "../src/utils/scheduledTaskQueue.js";

test("handshake TTL exceeds max task duration", () => {
  assert.ok(
    REQUEST_TTL > DEFAULT_TASK_TIMEOUT_MS,
    "handshake TTL must outlive the longest task, else push resumes mid-task",
  );
});

test("handoff timeout is long enough for a full battle to settle", () => {
  assert.ok(
    HANDOFF_TIMEOUT_MS >= DEFAULT_TASK_TIMEOUT_MS / 12,
    "scheduled tasks must not give up waiting while a long battle is still running",
  );
});

test("coordination switch is persisted as a shared value", () => {
  const c = setup(false);
  assert.equal(c.isEnabled(), false);
  c.setEnabled(true);
  assert.equal(localStorage.getItem("taskCoordinationEnabled"), "1");
  assert.equal(c.isEnabled(), true);
  c.setEnabled(false);
  assert.equal(localStorage.getItem("taskCoordinationEnabled"), "0");
  assert.equal(c.isEnabled(), false);
});

const setup = (enabled = false) => {
  setActivePinia(createPinia());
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
  globalThis.sessionStorage = globalThis.sessionStorage || {
    _d: {},
    getItem(k) {
      return this._d[k] ?? null;
    },
    setItem(k, v) {
      this._d[k] = String(v);
    },
  };
  localStorage._d = {};
  sessionStorage._d = {};
  const c = useTaskCoordinator();
  if (enabled) c.setEnabled(true);
  return c;
};

// 模拟「其他标签页」写入握手记录 / 推关声明
const writeHandshake = (tokenId, patch) => {
  const raw = localStorage.getItem("taskCoordinatorRequests");
  const all = raw ? JSON.parse(raw) : {};
  all[tokenId] = {
    state: HANDSHAKE.REQUESTED,
    by: "other-tab",
    at: Date.now(),
    ...patch,
  };
  localStorage.setItem("taskCoordinatorRequests", JSON.stringify(all));
};
const writeClaim = (tokenId, by = "other-tab") => {
  localStorage.setItem(
    "taskCoordinatorPushingClaims",
    JSON.stringify({ [tokenId]: { by, at: Date.now() } }),
  );
};

const A = "token-A";
const C = "token-C";
const B = "token-B";

test("global switch is off by default and disables coordination", () => {
  const c = setup();
  assert.equal(c.isEnabled(), false);
  c.acquireForPush(A);
  assert.equal(c.requestForScheduled(A), false, "off => no handoff requested");
  assert.equal(c.shouldPushPause(A), false, "off => push never pauses");
});

test("switch enables coordination and persists", () => {
  const c = setup();
  c.setEnabled(true);
  assert.equal(c.isEnabled(), true);
  assert.equal(localStorage.getItem("taskCoordinationEnabled"), "1");
  c.setEnabled(false);
  assert.equal(c.isEnabled(), false);
  assert.equal(localStorage.getItem("taskCoordinationEnabled"), "0");
});

test("push acquires account and releases it", () => {
  const c = setup(true);
  assert.equal(c.acquireForPush(A), true);
  assert.equal(c.getSlot(A).owner, OWNER.PUSHING);
  assert.equal(c.shouldPushPause(A), false);
  c.releaseFromPush(A);
  assert.equal(c.getSlot(A).owner, OWNER.IDLE);
});

test("full local handshake: request → pending → yield/ack → clear → release → resume", () => {
  const c = setup(true);
  c.acquireForPush(A);
  assert.equal(c.requestForScheduled(A), true);
  assert.equal(c.shouldPushPause(A), true);
  assert.deepEqual(c.pendingHandoff([A]), [A], "waiting for ACK");
  c.pushYieldIfNeeded(A);
  assert.equal(c.getSlot(A).owner, OWNER.SCHEDULED);
  assert.equal(c.getHandshake(A).state, HANDSHAKE.ACKED, "yield writes ACK");
  assert.deepEqual(c.pendingHandoff([A]), [], "ACK clears pending");
  c.releaseFromScheduled(A);
  assert.equal(c.getHandshake(A).state, HANDSHAKE.RELEASED);
  assert.equal(c.resumePush(A), true);
  assert.equal(c.getSlot(A).owner, OWNER.PUSHING);
});

test("ACB group: only pushing accounts A,C are handed off; B runs immediately", () => {
  const c = setup(true);
  const all = [A, C, B];
  c.acquireForPush(A);
  c.acquireForPush(C);
  const requested = all.filter((id) => c.requestForScheduled(id));
  assert.deepEqual(requested, [A, C], "only pushing accounts request handoff");
  assert.deepEqual(c.pendingHandoff(all), [A, C], "B is never pending");
  c.pushYieldIfNeeded(A);
  c.pushYieldIfNeeded(C);
  assert.equal(c.pendingHandoff(all).length, 0);
  assert.equal(c.getSlot(B).owner, OWNER.IDLE, "B unaffected");
});

test("claimPushing lets cross-tab scheduled request handoff on non-pushed account", () => {
  const c = setup(true);
  // 本标签页没有本地推关，但对方标签页声明在推 A
  writeClaim(A);
  assert.equal(c.hasPushClaim(A), true);
  assert.equal(
    c.requestForScheduled(A),
    true,
    "remote push claim triggers ACK handshake",
  );
  assert.deepEqual(c.pendingHandoff([A]), [A], "waiting for remote ACK");
});

test("cross-tab ACK: only other-tab ack clears pending", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  assert.deepEqual(c.pendingHandoff([A]), [A]);
  // 对方标签页写入 acked
  writeHandshake(A, { state: HANDSHAKE.ACKED, ackBy: "other-tab" });
  assert.equal(c.hasAck(A), true);
  assert.deepEqual(
    c.pendingHandoff([A]),
    [],
    "ACK from other tab clears pending",
  );
});

test("self-ack does not count (防自问自答)", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  // 对方把 ackBy 写成请求方自己的 tabId —— 不能算有效 ACK
  writeHandshake(A, { state: HANDSHAKE.ACKED, ackBy: c.tabId });
  assert.equal(c.hasAck(A), false);
});

test("cross-tab incoming request pauses push and yields write ACK", () => {
  const c = setup(true);
  c.acquireForPush(A);
  // 对方标签页发起请求
  writeHandshake(A, { state: HANDSHAKE.REQUESTED, by: "other-tab" });
  assert.equal(c.hasIncomingRequest(A), true);
  assert.equal(
    c.shouldPushPause(A),
    true,
    "push must pause on incoming request",
  );
  assert.equal(c.pushYieldIfNeeded(A), true);
  assert.equal(c.getHandshake(A).state, HANDSHAKE.ACKED, "yield writes ACK");
  assert.equal(c.getHandshake(A).ackBy, c.tabId);
});

test("released handshake lets push resume across tabs", () => {
  const c = setup(true);
  c.acquireForPush(A);
  writeHandshake(A, { state: HANDSHAKE.REQUESTED, by: "other-tab" });
  c.pushYieldIfNeeded(A);
  assert.equal(c.isReleased(A), false);
  writeHandshake(A, { state: HANDSHAKE.RELEASED, by: "other-tab" });
  assert.equal(c.isReleased(A), true);
  assert.equal(c.resumePush(A), true);
});

test("releasing own request writes released so other tab can resume", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  c.releaseFromScheduled(A);
  assert.equal(c.getHandshake(A).state, HANDSHAKE.RELEASED);
});

test("expired handshake is ignored", () => {
  const c = setup(true);
  // 显式设置已过期的 expiresAt（与 TTL 具体数值解耦）
  writeHandshake(A, {
    state: HANDSHAKE.REQUESTED,
    by: "other-tab",
    expiresAt: Date.now() - 1000,
  });
  assert.equal(c.getHandshake(A), null);
  assert.equal(c.shouldPushPause(A), false);
});

test("turning switch off clears coordination state", () => {
  const c = setup(true);
  c.acquireForPush(A);
  c.requestForScheduled(A);
  c.setEnabled(false);
  assert.equal(c.getSlot(A).owner, OWNER.IDLE);
  assert.equal(c.shouldPushPause(A), false);
});

test("accounts are isolated from each other", () => {
  const c = setup(true);
  c.acquireForPush(A);
  c.acquireForPush(C);
  c.requestForScheduled(C);
  c.pushYieldIfNeeded(C);
  assert.equal(c.getSlot(A).owner, OWNER.PUSHING);
  assert.equal(c.getSlot(C).owner, OWNER.SCHEDULED);
  assert.equal(c.shouldPushPause(A), false);
  assert.equal(c.shouldPushPause(C), true);
});

test("ACK refreshes expiry so long-running task does not expire mid-flight", () => {
  const c = setup(true);
  // 模拟对方标签页发起请求（带 expiresAt）
  writeHandshake(A, {
    state: HANDSHAKE.REQUESTED,
    by: "other-tab",
    expiresAt: Date.now() + 5 * 60 * 1000,
  });
  const before = c.getHandshake(A).expiresAt;
  // 本标签页让出写 ACK：expiresAt 应被刷新（不早于原值）
  c.acquireForPush(A);
  c.pushYieldIfNeeded(A);
  const h = c.getHandshake(A);
  assert.ok(h.expiresAt >= before, "ACK must not shorten handshake lifetime");
  assert.equal(h.state, HANDSHAKE.ACKED);
});

test("expired handshake is treated as released so push can resume", () => {
  const c = setup(true);
  writeHandshake(A, {
    state: HANDSHAKE.ACKED,
    by: "other-tab",
    at: Date.now() - 6 * 60 * 1000,
    expiresAt: Date.now() - 1000, // 已过期
  });
  assert.equal(c.getHandshake(A), null);
  assert.equal(c.isReleased(A), true, "expired => push may resume");
});

test("releaseFromPush clears SCHEDULED slot (cross-tab stop dedadlock)", () => {
  const c = setup(true);
  c.acquireForPush(A);
  c.slots[A].owner = OWNER.SCHEDULED;
  c.releaseFromPush(A);
  assert.equal(c.getSlot(A).owner, OWNER.IDLE);
  assert.equal(c.acquireForPush(A), true, "account can be pushed again");
});

test("renewHandshake extends expiry for own active request only", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  // 把 expiresAt 调到刚过期边缘，再续期
  const hs = JSON.parse(localStorage.getItem("taskCoordinatorRequests"));
  hs[A].expiresAt = Date.now() + 1000;
  localStorage.setItem("taskCoordinatorRequests", JSON.stringify(hs));
  assert.equal(c.renewHandshake(A), true);
  assert.ok(c.getHandshake(A).expiresAt > Date.now() + 1000, "expiry extended");

  // 别人的请求不能被本标签页续期
  writeHandshake(C, { state: HANDSHAKE.REQUESTED, by: "other-tab" });
  assert.equal(c.renewHandshake(C), false, "cannot renew other tab's request");
});

test("renewHandshake does not extend a released request", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  c.releaseFromScheduled(A);
  assert.equal(
    c.renewHandshake(A),
    false,
    "released request must not be renewed",
  );
});

test("push-side handoff wait outlives the longest scheduled task", () => {
  assert.ok(
    PUSH_HANDOFF_TIMEOUT_MS > REQUEST_TTL,
    "push must wait past the handshake TTL, not just the request-side ACK wait",
  );
  assert.ok(PUSH_HANDOFF_TIMEOUT_MS > DEFAULT_TASK_TIMEOUT_MS);
  assert.ok(PUSH_HANDOFF_TIMEOUT_MS > HANDOFF_TIMEOUT_MS);
});

test("turning coordination off keeps an active scheduled task protected", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  c.pushYieldIfNeeded(A);
  assert.equal(c.getHandshake(A).state, HANDSHAKE.ACKED);

  c.setEnabled(false);
  assert.ok(c.getHandshake(A), "active handshake must survive reset");
  assert.equal(
    c.getSlot(A).owner,
    OWNER.SCHEDULED,
    "active scheduled owner must survive reset",
  );
});

test("canceled preempt removes only a not-yet-acked request", () => {
  const c = setup(true);
  writeClaim(A);
  c.requestForScheduled(A);
  assert.equal(c.getHandshake(A).state, HANDSHAKE.REQUESTED);

  assert.equal(c.releasePreemptHandshakes([A]), true);
  assert.equal(c.getHandshake(A), null);
  assert.equal(c.getSlot(A).scheduledWaiting, false);
});
