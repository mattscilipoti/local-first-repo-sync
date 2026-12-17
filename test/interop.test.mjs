// The JavaScript package and the Go reference (reference/go) against one repository: the fake GitHub, which a JS
// device uses in-process and a Go device reaches over HTTP (test/serve-fake.mjs). This is the check that the two
// implementations agree beyond the vectors and the scenarios: a file one writes, the other reads.
//
// The apps' data models differ (Yjs here, nothing in Go), and the format never looks inside the state. So the Go
// side carries state as opaque bytes: it publishes a Yjs update this test made, and reports every state it merged.
//
// Needs Go 1.27 or later. Without it the tests are skipped with a note, so a machine without Go can still run
// `node --test`; set REQUIRE_GO=1 to make a missing Go a failure instead (the devcontainer has it).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import * as format from "../src/format.js";
import { FakeGitHub, TOKEN, REPO } from "../src/testing/fake-github.js";
import { buildRecoveryRecord, parseRecoveryRecord, recoveryRecordToJSON } from "../src/recovery.js";
import { device, keysOfState } from "./helpers.js";
import { serveFake } from "./serve-fake.mjs";

const goDir = new URL("../reference/go/", import.meta.url).pathname;
const hex = (b) => Buffer.from(b).toString("hex");
const GO_DEVICE = "9999999999999999";

function goVersion() {
  const out = spawnSync("go", ["version"], { encoding: "utf8" });
  const match = out.status === 0 && /go(\d+)\.(\d+)/.exec(out.stdout);
  return match ? [Number(match[1]), Number(match[2])] : null;
}
const version = goVersion();
const haveGo = version && (version[0] > 1 || version[1] >= 27);
const skip = haveGo ? false : "Go 1.27 or later not found (REQUIRE_GO=1 makes this a failure)";
if (!haveGo && process.env.REQUIRE_GO) throw new Error(skip);

const workDir = mkdtempSync(join(tmpdir(), "interop-"));
const binary = join(workDir, "interop");

/** A Yjs update holding the given keys in the map "items", the state a Go device carries as plain bytes. */
const stateWith = (...keys) => {
  const doc = new Y.Doc();
  for (const key of keys) doc.getMap("items").set(key, true);
  return Y.encodeStateAsUpdate(doc);
};

/** One run of the Go device. Secret and token go in on standard input, as in the helper's contract. */
function runGo(request) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`go helper exited ${code}: ${err}`))));
    child.stdin.end(JSON.stringify(request));
  });
}

/** The keys of every state the Go device merged, as one list. */
const keysReceived = (answer) =>
  (answer.receivedHex ?? []).flatMap((h) => keysOfState(new Uint8Array(Buffer.from(h, "hex")))).sort();

async function setup() {
  const github = new FakeGitHub();
  const server = await serveFake(github);
  const base = { baseUrl: server.baseUrl, repo: REPO, token: TOKEN, appId: "test-app", project: "test-app", deviceId: GO_DEVICE };
  return { github, server, base };
}

test.before(() => {
  if (!haveGo) return;
  const build = spawnSync("go", ["build", "-o", binary, "./cmd/interop"], { cwd: goDir, encoding: "utf8" });
  assert.equal(build.status, 0, `go build failed:\n${build.stderr}`);
});
test.after(() => rmSync(workDir, { recursive: true, force: true }));

test("a file written by JavaScript is read by Go, and one written by Go is read by JavaScript", { skip }, async () => {
  const { github, server, base } = await setup();
  try {
    const js = device(github);
    js.set("from-js");
    await js.sync.connect({ repo: REPO, token: TOKEN });
    assert.equal(js.sync.status().state, "ok");
    const { secret } = js.sync.settings;

    // Go joins with the JavaScript device's secret and publishes its own state.
    const first = await runGo({ ...base, secret, stateHex: hex(stateWith("from-go")) });
    assert.equal(first.result, "ok");
    assert.deepEqual(first.status, { state: "ok", code: "ok", names: null }, "Go reads the JavaScript file without complaint");
    assert.deepEqual(keysReceived(first), ["from-js"], "Go received the JavaScript device's state, byte for byte");

    // The file Go wrote opens in JavaScript with the shared secret, as Go's device, with counter 1.
    const goFile = new Uint8Array(github.files.get(`${GO_DEVICE}.bin`).bytes);
    const opened = await format.open({ secret, appId: "test-app", project: "test-app", deviceId: GO_DEVICE, file: goFile });
    assert.equal(opened.outcome, "ok");
    assert.equal(opened.counter, 1);
    assert.deepEqual(keysOfState(opened.plaintext), ["from-go"]);

    // And the JavaScript device merges it in a normal round.
    await js.sync.sync();
    assert.deepEqual(js.keys(), ["from-go", "from-js"]);
    assert.equal(js.sync.status().state, "ok");
  } finally {
    await server.close();
  }
});

test("Go keeps counting from its own file across runs, and idle rounds write nothing in either language", { skip }, async () => {
  const { github, server, base } = await setup();
  try {
    const js = device(github);
    await js.sync.connect({ repo: REPO, token: TOKEN });
    const { secret } = js.sync.settings;
    const counterOfGo = async () =>
      (await format.open({ secret, appId: "test-app", project: "test-app", deviceId: GO_DEVICE, file: new Uint8Array(github.files.get(`${GO_DEVICE}.bin`).bytes) })).counter;

    await runGo({ ...base, secret, stateHex: hex(stateWith("one")) });
    assert.equal(await counterOfGo(), 1);
    // A new process, so nothing is remembered but the repository: R11 says it reads its own file's counter first.
    await runGo({ ...base, secret, stateHex: hex(stateWith("one", "two")), edited: true });
    assert.equal(await counterOfGo(), 2, "the second run wrote counter 2, not 1 again");

    // R8: an idle round writes nothing. Count the writes each side sends.
    const writes = () => github.calls.filter((c) => c.method === "PUT").length;
    const before = writes();
    await js.sync.sync(); // merges Go's file: a merge from the repository is not pushed back
    await runGo({ ...base, secret, stateHex: hex(stateWith("one", "two")), rounds: 2 }); // unchanged: reads, writes nothing
    assert.equal(writes(), before, "no write by either side");
    assert.deepEqual(js.keys(), ["one", "two"]);
  } finally {
    await server.close();
  }
});

test("both languages give the same status code for the same situation (SPEC.md §12)", { skip }, async () => {
  const { github, server, base } = await setup();
  try {
    const js = device(github);
    js.set("from-js");
    await js.sync.connect({ repo: REPO, token: TOKEN });
    const { secret } = js.sync.settings;
    const wrong = secret[0] === "A" ? `B${secret.slice(1)}` : `A${secret.slice(1)}`;

    // R13: a device with a mistyped secret, no file of its own, reads nothing and finds a file failing the key check.
    const go = await runGo({ ...base, secret: wrong, stateHex: hex(stateWith("x")) });
    const other = device(github);
    other.sync.joinFromLink(`#repo=${REPO}&project=test-app&secret=${wrong}`);
    other.set("x");
    await other.sync.connect({ repo: REPO, token: TOKEN });
    const jsStatus = other.sync.status();
    assert.equal(go.status.code, "this-device-key");
    assert.equal(go.status.code, jsStatus.code, "same code");
    assert.deepEqual(go.status.names, jsStatus.names, "same file names");
    assert.equal(github.files.has(`${GO_DEVICE}.bin`), false, "Go wrote nothing under the doubtful key (R13)");

    // R5: no secret and the repository already holds data.
    const refused = await runGo({ ...base, deviceId: "8888888888888888", secret: "", stateHex: hex(stateWith("y")) });
    const jsRefused = await device(github).sync.connect({ repo: REPO, token: TOKEN }).catch((error) => error.code);
    assert.equal(refused.result, "repo-has-data");
    assert.equal(refused.result, jsRefused, "same refusal");
  } finally {
    await server.close();
  }
});

test("a recovery record or sync link made by one language restores a device in the other (SPEC.md §7, §8)", { skip }, async () => {
  const { github, server, base } = await setup();
  try {
    const js = device(github);
    js.set("from-js");
    await js.sync.connect({ repo: REPO, token: TOKEN });

    // JavaScript's record restores a Go device, which then reads the JavaScript device's file.
    const record = recoveryRecordToJSON(buildRecoveryRecord(js.sync.settings, { appId: "test-app" }));
    const restored = await runGo({ ...base, secret: "", record, stateHex: hex(stateWith("from-go")) });
    assert.equal(restored.result, "ok");
    assert.equal(restored.status.code, "ok");
    assert.deepEqual(keysReceived(restored), ["from-js"]);

    // Go's record and link restore a JavaScript device (a new one, with nothing else), which reads Go's file.
    const fromRecord = device(github);
    fromRecord.sync.joinFromRecord(parseRecoveryRecord(restored.record));
    assert.equal(fromRecord.sync.settings.secret, js.sync.settings.secret);
    await fromRecord.sync.connect({ repo: REPO, token: TOKEN });
    assert.deepEqual(fromRecord.keys(), ["from-go", "from-js"]);

    const fromLink = device(github);
    assert.equal(fromLink.sync.joinFromLink(restored.link), true, "JavaScript reads the link Go wrote");
    assert.equal(fromLink.sync.settings.secret, js.sync.settings.secret);
    assert.equal(fromLink.sync.settings.project, "test-app");
    // and the other way: Go reads a link JavaScript wrote, including the repository and project in it.
    const link = js.sync.syncLink("https://example.org/app");
    const goFromLink = await runGo({ ...base, deviceId: "7777777777777777", secret: new URLSearchParams(link.split("#")[1]).get("secret"), stateHex: hex(stateWith("z")) });
    assert.equal(goFromLink.status.code, "ok");
    assert.equal(link.split("#")[1], restored.link.split("#")[1], "both languages write the same fragment, in the same order");
  } finally {
    await server.close();
  }
});

test("both languages refuse the same recovery records with the same code (R9, R10, SPEC.md §12)", { skip }, async () => {
  const { github, server, base } = await setup();
  try {
    const js = device(github);
    js.sync.joinFromLink(`#repo=${REPO}&project=test-app&secret=AAECAwQFBgcICQoLDA0ODw`);
    const good = buildRecoveryRecord(js.sync.settings, { appId: "test-app" });
    const cases = {
      "older schema": { ...good, schema: "local-first-recovery/1" },
      "newer schema": { ...good, schema: "local-first-recovery/3" },
      "unknown format version": { ...good, format: { version: 3 } },
      "kdf contradicts the version": { ...good, format: { ...good.format, kdf: "PBKDF2-SHA256" } },
      "salt contradicts the version": { ...good, format: { ...good.format, salt: "elsewhere" } },
      "ivBytes contradicts the version": { ...good, format: { ...good.format, ivBytes: 16 } },
      "descriptive format fields left out": { ...good, format: { version: 2 } },
      "bad repository": { ...good, repo: "nonsense" },
      "short secret": { ...good, secret: "short" },
      "bad project": { ...good, project: "../x" },
      "other host": { ...good, host: "gitlab" },
      "key generation 2": { ...good, keyGeneration: 2 },
      "another app's record": { ...good, app: "different-app" },
    };
    for (const [name, record] of Object.entries(cases)) {
      const fresh = device(github);
      let jsCode = "ok";
      try {
        fresh.sync.joinFromRecord(record);
      } catch (error) {
        jsCode = error.code;
      }
      const go = await runGo({ ...base, checkRecord: JSON.stringify(record) });
      assert.equal(go.result, jsCode, `${name}: Go says ${go.result}, JavaScript says ${jsCode}`);
    }
  } finally {
    await server.close();
  }
});
