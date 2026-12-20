// Writes src/timings.js and reference/go/timings.go from shared/timings.json, the single source for these values.
// Nothing reads the JSON at run time (the package runs in browsers, and Go would need embedding); instead the
// generated files are committed, and test/timings.test.mjs and CI fail if they differ from what this writes, the
// same way the test vectors are checked. Run: npm run timings
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const source = JSON.parse(readFileSync(new URL("shared/timings.json", root), "utf8"));

/** POLL_INTERVAL_MS -> PollInterval (Go names a Duration for what it is, so the unit is not in the name). */
const goName = (name) => name.replace(/_MS$/, "").split("_").map((w) => w[0] + w.slice(1).toLowerCase()).join("");
const comment = (text, prefix) => text.match(/.{1,100}(\s|$)/g).map((l) => `${prefix}${l.trim()}`).join("\n");

const HEADER = "Generated from shared/timings.json by scripts/generate-timings.mjs (npm run timings). Do not edit by hand:\nchange the JSON and regenerate. A test fails if this file and the JSON disagree.";

export function render() {
  const js = [
    ...HEADER.split("\n").map((l) => `// ${l}`),
    "",
    ...source.timings.flatMap((t) => [comment(t.why, "// "), `export const ${t.name} = ${t.ms};`, ""]),
  ].join("\n").trimEnd() + "\n";
  const go = [
    ...HEADER.split("\n").map((l) => `// ${l}`),
    "",
    "package reposync",
    "",
    'import "time"',
    "",
    ...source.timings.flatMap((t) => [comment(t.why, "// "), `const ${goName(t.name)} = ${t.ms} * time.Millisecond`, ""]),
  ].join("\n").trimEnd() + "\n";
  return { "src/timings.js": js, "reference/go/timings.go": go };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [path, text] of Object.entries(render())) writeFileSync(new URL(path, root), text);
}
