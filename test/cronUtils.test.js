import assert from "node:assert/strict";
import test from "node:test";
import {
  matchesCronExpression,
  parseCronField,
  validateCronExpression,
} from "../src/utils/batch/cronUtils.js";

test("weekday 7 is normalized to Sunday", () => {
  const sunday = new Date(2026, 11, 6, 8, 30);
  assert.equal(validateCronExpression("30 8 * * 7").valid, true);
  assert.equal(matchesCronExpression("30 8 * * 7", sunday), true);
  assert.equal(matchesCronExpression("30 8 * * 0", sunday), true);
  assert.deepEqual(parseCronField("7", 0, 7), [0]);
});

test("cron numeric fields reject partial and fractional values", () => {
  assert.equal(validateCronExpression("1.9 * * * *").valid, false);
  assert.equal(validateCronExpression("1abc * * * *").valid, false);
  assert.equal(validateCronExpression("*/1.5 * * * *").valid, false);
  assert.equal(validateCronExpression("15.5W * * *").valid, false);
});

test("invalid cron steps fail closed without looping", () => {
  assert.equal(validateCronExpression("*/0 * * * *").valid, false);
  assert.deepEqual(parseCronField("*/0", 0, 59), []);
  assert.equal(
    matchesCronExpression("*/0 * * * *", new Date(2026, 11, 6, 8, 30)),
    false,
  );
});
