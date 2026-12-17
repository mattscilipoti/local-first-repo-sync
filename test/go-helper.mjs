// Shared by the tests that run the Go reference (reference/go) as a second device: build the helper program
// once, run it with a request on standard input, and read what it merged. Test tooling only.
//
// Needs Go 1.27 or later. Without it the tests are skipped with a note, so a machine without Go can still run
// `node --test`; set REQUIRE_GO=1 to make a missing Go a failure instead (the devcontainer has it).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { keysOfState } from "./helpers.js";

const goDir = new URL("../reference/go/", import.meta.url).pathname;
export const hex = (b) => Buffer.from(b).toString("hex");

function goVersion() {
  const out = spawnSync("go", ["version"], { encoding: "utf8" });
  const match = out.status === 0 && /go(\d+)\.(\d+)/.exec(out.stdout);
  return match ? [Number(match[1]), Number(match[2])] : null;
}
const version = goVersion();
export const haveGo = Boolean(version && (version[0] > 1 || version[1] >= 27));
/** Pass as `{ skip }` to a test: false when Go is there, else the reason. */
export const skip = haveGo ? false : "Go 1.27 or later not found (REQUIRE_GO=1 makes this a failure)";
if (!haveGo && process.env.REQUIRE_GO) throw new Error(skip);

const workDir = mkdtempSync(join(tmpdir(), "interop-"));
const binary = join(workDir, "interop");

/** Build the helper program. Call it from test.before / before. */
export function buildGo() {
  if (!haveGo) return;
  const build = spawnSync("go", ["build", "-o", binary, "./cmd/interop"], { cwd: goDir, encoding: "utf8" });
  if (build.status !== 0) throw new Error(`go build failed:\n${build.stderr}`);
}
/** Remove the built program. Call it from test.after / after. */
export const cleanupGo = () => rmSync(workDir, { recursive: true, force: true });

/** A Yjs update holding the given keys in the map "items", the state a Go device carries as plain bytes. */
export const stateWith = (...keys) => {
  const doc = new Y.Doc();
  for (const key of keys) doc.getMap("items").set(key, true);
  return Y.encodeStateAsUpdate(doc);
};

/** One run of the Go device. Secret and token go in on standard input, as in the helper's contract. */
export function runGo(request) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`go helper exited ${code}: ${err}`));
      // The helper explains an error answer on standard error. Some tests expect one, so it is shown only when
      // asked for (INTEROP_VERBOSE=1), for finding out why an answer was not "ok".
      if (err && process.env.INTEROP_VERBOSE) console.error(err.trimEnd());
      resolve(JSON.parse(out));
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/** The keys of every state the Go device merged, as one list. */
export const keysReceived = (answer) =>
  (answer.receivedHex ?? []).flatMap((h) => keysOfState(new Uint8Array(Buffer.from(h, "hex")))).sort();
