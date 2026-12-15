// Every rule (R1, R2, ...) and every acceptance item (§9.1, §9.2, ...) in SPEC.md must be named in the
// title of at least one test. Why: the spec is the authority (AGENTS.md), and this turns "map the tests
// to §9" from a one-off review into a check, so a rule added to the spec fails here until it is tested.
// It checks that a test claims the item, not that the test is good; that part is still review.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const spec = readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
const testDir = new URL("./", import.meta.url);

/** The titles of every test(...) in the test folder, template-literal titles included. */
function testTitles() {
  return readdirSync(testDir)
    // Not this file: its own titles name rules ("R1, R2, ...") without testing them.
    .filter((file) => file.endsWith(".test.mjs") && file !== "spec-coverage.test.mjs")
    .flatMap((file) =>
      [...readFileSync(new URL(file, testDir), "utf8").matchAll(/\btest\(\s*(["'`])((?:\\.|(?!\1).)*)\1/g)].map(
        (match) => match[2],
      ),
    );
}

function rulesInSpec() {
  return [...new Set([...spec.matchAll(/\bR(\d+)\b/g)].map((match) => Number(match[1])))].sort((a, b) => a - b);
}

/** The numbered items of SPEC.md §9, from its heading to the next "## " heading. */
function acceptanceItems() {
  const start = spec.indexOf("\n## 9.");
  assert.ok(start >= 0, "SPEC.md has a §9");
  const end = spec.indexOf("\n## ", start + 1);
  const section = spec.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]));
}

test("every rule R1, R2, ... in SPEC.md is named by at least one test", () => {
  const titles = testTitles();
  const rules = rulesInSpec();
  assert.ok(rules.length >= 12, "the rules were found");
  const missing = rules.filter((n) => !titles.some((title) => new RegExp(`\\bR${n}\\b`).test(title)));
  assert.deepEqual(missing.map((n) => `R${n}`), [], "rules without a test");
});

test("every acceptance item of SPEC.md §9 is named by at least one test", () => {
  const titles = testTitles();
  const items = acceptanceItems();
  assert.ok(items.length >= 11, "the items were found");
  const missing = items.filter((n) => !titles.some((title) => new RegExp(`§9\\.${n}(?!\\d)`).test(title)));
  assert.deepEqual(missing.map((n) => `§9.${n}`), [], "acceptance items without a test");
});
