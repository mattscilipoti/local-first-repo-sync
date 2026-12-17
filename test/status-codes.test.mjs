// SPEC.md §12 lists every status and error code. This keeps that table and src/messages.js from drifting:
// a code added to one without the other fails here. Why: a Go (or Kotlin) implementation reads the spec, not
// the JavaScript, so the spec must be complete (AGENTS.md: the spec is the authority).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_MESSAGES } from "../src/messages.js";

const spec = readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
const section = spec.slice(spec.indexOf("\n## 12."));

/** Every `code` in backticks that starts a table row's first or last cell. */
const specCodes = new Set(
  [...section.matchAll(/^\| (?:\d+ \| )?`([a-z-]+)` \|/gm), ...section.matchAll(/\| `([a-z-]+)` \|$/gm)].map((m) => m[1]),
);

test("SPEC.md §12 names every code in messages.js", () => {
  const missing = Object.keys(DEFAULT_MESSAGES).filter((code) => !specCodes.has(code));
  assert.deepEqual(missing, [], "codes in messages.js but not in SPEC.md §12");
});

test("SPEC.md §12 names no code that messages.js lacks (not-set-up has no message by design)", () => {
  const extra = [...specCodes].filter((code) => code !== "not-set-up" && !(code in DEFAULT_MESSAGES));
  assert.deepEqual(extra, [], "codes in SPEC.md §12 but not in messages.js");
});
