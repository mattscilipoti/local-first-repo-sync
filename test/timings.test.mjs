// shared/timings.json is the single source for the waits and intervals (JavaScript and Go both take them from it).
// Nothing reads it at run time, so this is what stops the generated files drifting from it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { render } from "../scripts/generate-timings.mjs";
import * as timings from "../src/timings.js";

const root = new URL("../", import.meta.url);

test("the generated timing files match shared/timings.json; run `npm run timings` if this fails", () => {
  for (const [path, expected] of Object.entries(render())) {
    assert.equal(readFileSync(new URL(path, root), "utf8"), expected, `${path} is out of date`);
  }
});

test("the timings are the values SPEC.md section 6 states for a rate limit: 1 minute, doubling to 15, never over an hour", () => {
  assert.equal(timings.RATE_LIMIT_UNSTATED_WAIT_MS, 60_000);
  assert.equal(timings.RATE_LIMIT_UNSTATED_WAIT_CAP_MS, 15 * 60_000);
  assert.equal(timings.RATE_LIMIT_WAIT_CAP_MS, 60 * 60_000);
});
