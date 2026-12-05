import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  normalizeLimit,
  validateCronExpression,
  validateTaskPayload,
  validateTokenPayload,
} from "../render-backend/lib/requestValidation.js";
import {
  connectionQueue,
  createConnectionManager,
} from "../src/utils/batch/connectionManager.js";
import worker from "../worker.js";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("connection manager releases its slot when a token disappears during retry", async () => {
  connectionQueue.active = 0;
  const tokens = [{ id: "account-a", token: "t", wsUrl: "w" }];
  let closeCount = 0;
  const manager = createConnectionManager({
    tokenStore: {
      getWebSocketStatus: () => "disconnected",
      createWebSocketConnection: () => {
        tokens.length = 0;
      },
      closeWebSocketConnection: () => {
        closeCount += 1;
      },
      sendMessageWithPromise: async () => ({}),
      setBattleVersion: () => {},
    },
    batchSettings: {
      maxActive: 1,
      connectionTimeout: 1,
      reconnectDelay: 0,
    },
    addLog: () => {},
  });

  await assert.rejects(
    () => manager.ensureConnection("account-a", tokens, 1),
    /Token not found during retry/,
  );
  assert.equal(connectionQueue.active, 0, "slot must be returned on failure");
  assert.ok(closeCount >= 1, "failed connection must be closed");
});

test("backend DTO validation strips unknown fields and rejects unsafe payloads", () => {
  const token = validateTokenPayload({
    name: "A",
    token: "abc",
    unknownField: "drop-me",
    enabled: "true",
  });
  assert.deepEqual(token.value, {
    name: "A",
    token: "abc",
    enabled: true,
  });
  const unsafe = JSON.parse('{"name":"A","__proto__":{}}');
  assert.ok(validateTokenPayload(unsafe).error);
  assert.ok(validateTaskPayload({ cron_expr: 42 }).error);
});

test("backend cron validation and limit parsing reject bad values", () => {
  assert.equal(validateCronExpression("*/5 8-18 * * 1-5"), true);
  assert.equal(validateCronExpression("0 0 * * * *"), true);
  assert.equal(validateCronExpression("*/0 * * * *"), false);
  assert.equal(validateCronExpression("0 25 * * *"), false);
  assert.equal(normalizeLimit("-10", 100, 100), 100);
  assert.equal(normalizeLimit("abc", 100, 100), 100);
  assert.equal(normalizeLimit("999", 100, 100), 100);
  assert.equal(normalizeLimit("12", 100, 100), 12);
});

test("worker blocks unknown origins and reflects allowed origins", async () => {
  const blocked = await worker.fetch(
    new Request("https://example.com/api/hortor/ping", {
      headers: { Origin: "https://evil.example" },
    }),
    {},
  );
  assert.equal(blocked.status, 403);

  const preflight = await worker.fetch(
    new Request("https://example.com/api/hortor/ping", {
      method: "OPTIONS",
      headers: { Origin: "https://okkkdoj34123.github.io" },
    }),
    {},
  );
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Origin"),
    "https://okkkdoj34123.github.io",
  );
});

test("worker does not forward a body for GET proxy requests", async () => {
  const originalFetch = globalThis.fetch;
  let forwardedBody = "unset";
  globalThis.fetch = async (target, init = {}) => {
    forwardedBody = init.body;
    return new Response("ok");
  };
  try {
    const response = await worker.fetch(
      new Request("https://example.com/api/hortor/ping"),
      {},
    );
    assert.equal(response.status, 200);
    assert.equal(forwardedBody, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("game engine loader caches completed stages and only retries failures", async () => {
  const source = await read("../src/utils/gameEngineLoader.js");
  assert.match(source, /completedStages/);
  assert.match(source, /runStage\("cocos"/);
  assert.match(source, /runStage\("defines"/);
  assert.match(source, /runStage\("engine"/);
  assert.match(source, /ENGINE_LOAD_TIMEOUT_MS/);
  assert.match(source, /loadingPromise = null/);
});

test("log center uses throttled persistence and exposes dispose", async () => {
  const source = await read("../src/stores/sharedLogCenter.js");
  assert.match(source, /PERSIST_INTERVAL_MS\s*=\s*2000/);
  assert.match(source, /const dispose = \(\) =>/);
  assert.doesNotMatch(source, /Math\.max\(seq, \.\.\./);
});

test("required build plugins fail fast and heavy libraries are split", async () => {
  const source = await read("../vite.config.js");
  assert.match(source, /required = false/);
  assert.match(source, /"unplugin-vue-router\/vite",[\s\S]*?true,/);
  assert.match(source, /manualChunks\(id\)/);
  assert.match(source, /vendor-html2canvas/);
  assert.match(source, /vendor-xlsx/);
});

test("moment dependency is replaced by native date logic", async () => {
  const base = await read("../src/utils/base.ts");
  assert.doesNotMatch(base, /from "moment"/);
  assert.match(base, /daysFromMonday/);
  const pkg = JSON.parse(await read("../package.json"));
  assert.equal(pkg.dependencies.moment, undefined);
  assert.equal(pkg.dependencies["@vicons/material"], undefined);
});
