import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("router uses explicit routes without generated-route bypasses", async () => {
  const source = await readFile(
    new URL("../src/router/index.js", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(source, /vue-router\/auto-routes/);
  assert.doesNotMatch(source, /generatedRoutes/);
  assert.doesNotMatch(source, /views\/DailyTasks\.vue/);
  assert.match(source, /path: "\/changelog"/);
  assert.match(source, /requiresToken: true/);
});
