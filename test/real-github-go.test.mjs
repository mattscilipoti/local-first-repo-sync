// The Go reference (reference/go) against the real GitHub API, with a JavaScript device on the other side.
// test/real-github.test.mjs checks the JavaScript transport against GitHub; this checks the Go transport, which
// was written from SPEC.md §6 and so far has met only the fake: the base64 wrapping GitHub sends, the ETag
// on a listing, the blob download by sha, the 409/422 on a stale sha, and the first write creating a folder.
//
// Opt-in (`npm run test:github` only), with the same two variables and the same rules as test/real-github.test.mjs (a PRIVATE repository
// kept for testing; a token limited to it; never GITHUB_TOKEN). Run it with `npm run test:github`.
// Needs Go 1.27 or later, like test/interop.test.mjs. scripts/preflight-github.mjs checks the variables, the
// repository and Go first.
//
// It works in its own folder, integration/<time>-<random>-go/devices, and removes its files at the end. An
// interrupted run leaves them behind (and a folder named repo-sync-it-go-<seconds>-<random> at the repository root): `npm run clean:test-repo` lists and removes them. The secret is random
// per run and never printed; the token is passed to the Go program on standard input, never on its command line.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import * as format from "../src/format.js";
import { RepoSync } from "../src/repo-sync.js";
import { GitHubTransport } from "../src/transports/github.js";
import { devicesDir } from "../src/names.js";
import { memoryStorage, keysOfState } from "./helpers.js";
import { skip as goSkip, buildGo, cleanupGo, runGo, stateWith, keysReceived, hex } from "./go-helper.mjs";

const repo = process.env.REPO_SYNC_TEST_REPO;
const token = process.env.REPO_SYNC_TEST_TOKEN;
const wanted = process.env.npm_lifecycle_event === "test:github";
const envSkip = !wanted
  ? "real GitHub is opt-in: run `npm run test:github`"
  : repo && token
    ? false
    : "set REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN to run against real GitHub";
// As in test/real-github.test.mjs: only `npm run test:github` runs this, and there a missing variable is an error.
if (wanted && envSkip) throw new Error(envSkip);
const skip = envSkip || goSkip;

const APP = "repo-sync-it";
const GO_DEVICE = "9999999999999999";
const run = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(2).toString("hex")}`;
const project = `integration/${run}-go`;
const dir = devicesDir(project);

/**
 * An app id of its own for a run that starts sync, since that puts the project at the app id (SPEC.md §2). It
 * holds the start time (seconds since 1970), so scripts/clean-test-repo.mjs can leave a run that is still going
 * alone. Lowercase letters, digits and hyphens, 40 characters at most: this is 31.
 */
const ownAppId = () => `${APP}-go-${Math.floor(Date.now() / 1000)}-${randomBytes(2).toString("hex")}`;


/**
 * Remove every file in a folder, and check again after a pause. GitHub's listing can lag a moment behind a write
 * (a file written just before was missing from the first listing, and was left behind), so one pass is not enough.
 */
async function clearFolder(transport, folder) {
  for (let pass = 0; pass < 4; pass++) {
    const { files = [] } = await transport.list(folder);
    for (const file of files) await transport.remove(folder, file.name, { sha: file.sha, message: "integration test: clean up" });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (pass > 0 && files.length === 0) return;
  }
}

describe("Go against real GitHub", { skip }, () => {
  let transport;

  before(async () => {
    buildGo();
    transport = new GitHubTransport({ repo, token });
    const { private: isPrivate } = await transport.verify();
    assert.equal(isPrivate, true, `${repo} is public; this test only writes to a private repository`);
    assert.deepEqual((await transport.list(dir)).files, [], `${dir} already exists`);
  });

  after(async () => {
    cleanupGo();
    if (!transport) return;
    await clearFolder(transport, dir);
  });

  test("a file written by JavaScript is read by Go, and one written by Go is read by JavaScript, through GitHub", async () => {
    const doc = new Y.Doc();
    const sync = new RepoSync({ appId: APP, project, Y, doc, storage: memoryStorage(), backgroundSync: false });
    const keys = () => [...doc.getMap("items").keys()].sort();
    try {
      doc.getMap("items").set("from-js", true);
      await sync.connect({ repo, token });
      assert.equal(sync.status().state, "ok", sync.status().message);
      const { secret } = sync.settings;
      const base = { repo, token, appId: APP, project, deviceId: GO_DEVICE, secret };

      // Go downloads what JavaScript wrote (blob by sha, GitHub's own base64) and publishes its first file,
      // into a folder GitHub already has.
      const first = await runGo({ ...base, stateHex: hex(stateWith("from-go")) });
      assert.equal(first.result, "ok");
      assert.equal(first.status.state, "ok", JSON.stringify(first.status));
      assert.deepEqual(keysReceived(first), ["from-js"]);

      // The bytes GitHub stored for Go's file open under the shared secret, in JavaScript's code.
      const entry = (await transport.list(dir)).files.find((f) => f.name === `${GO_DEVICE}.bin`);
      assert.ok(entry, "Go's file is in the repository");
      const opened = await format.open({ secret, appId: APP, project, deviceId: GO_DEVICE, file: await transport.read(dir, entry) });
      assert.equal(opened.outcome, "ok");
      assert.equal(opened.counter, 1);
      assert.deepEqual(keysOfState(opened.plaintext), ["from-go"]);

      await sync.sync();
      assert.deepEqual(keys(), ["from-go", "from-js"]);

      // A second Go process replaces its own file: a write that must name the current sha (R4), counter 2 (R11).
      const second = await runGo({ ...base, stateHex: hex(stateWith("from-go", "again")), edited: true });
      assert.equal(second.status.state, "ok", JSON.stringify(second.status));
      const replaced = (await transport.list(dir)).files.find((f) => f.name === `${GO_DEVICE}.bin`);
      assert.notEqual(replaced.sha, entry.sha, "the file was replaced");
      const again = await format.open({ secret, appId: APP, project, deviceId: GO_DEVICE, file: await transport.read(dir, replaced) });
      assert.equal(again.counter, 2);
    } finally {
      sync.stop();
    }
  });

  test("Go starts sync (R6), and a state GitHub wraps over many lines is downloaded and merged by JavaScript", async () => {
    // Starting sync puts the project at the app's id (SPEC.md §2), so this run needs an app id of its own: the
    // folder named after APP already holds other tests' files, and R5 rightly refuses to start sync beside them.
    const ownApp = ownAppId(); // lowercase, 40 characters at most (SPEC.md §2)
    const dirB = devicesDir(ownApp);
    // Random bytes, so the base64 spans many 60-character lines.
    const big = randomBytes(60_000).toString("base64");
    try {
      const started = await runGo({ repo, token, appId: ownApp, deviceId: GO_DEVICE, stateHex: hex(stateWith(`big:${big}`)) });
      assert.equal(started.status.state, "ok", JSON.stringify(started.status));
      const doc = new Y.Doc();
      const sync = new RepoSync({ appId: ownApp, project: ownApp, Y, doc, storage: memoryStorage(), backgroundSync: false });
      try {
        assert.equal(sync.joinFromLink(`#${new URLSearchParams({ repo, project: ownApp, secret: started.secret })}`), true);
        await sync.connect({ repo, token });
        assert.ok([...doc.getMap("items").keys()].includes(`big:${big}`), "JavaScript merged Go's whole state");
      } finally {
        sync.stop();
      }
    } finally {
      await clearFolder(transport, dirB);
    }
  });

  test("a restarted Go device carries on from its storage file, and JavaScript can take over that storage", async () => {
    const ownApp = ownAppId();
    const ownDir = devicesDir(ownApp);
    // The storage file holds the secret and the token (the token is what this checks survives a restart), so it
    // lives in a private temporary folder that is removed at the end, and nothing here prints its contents.
    const folder = mkdtempSync(join(tmpdir(), "real-store-"));
    const storageFile = join(folder, "store.json");
    try {
      const first = await runGo({ repo, token, appId: ownApp, storageFile, stateHex: hex(stateWith("one")) });
      assert.equal(first.status.state, "ok", JSON.stringify(first.status));
      // A new process with no token: the stored connection and token are used as they are.
      const second = await runGo({ repo, token: "", appId: ownApp, storageFile, stateHex: hex(stateWith("one", "two")), edited: true });
      assert.equal(second.status.state, "ok", JSON.stringify(second.status));
      assert.equal(second.deviceId, first.deviceId, "the device id is kept for life");
      assert.equal(second.secret, first.secret);

      const open = async () => {
        const files = (await transport.list(ownDir)).files;
        assert.equal(files.length, 1, "one file: the restarted device replaced its own");
        assert.equal(files[0].name, `${first.deviceId}.bin`);
        return format.open({ secret: first.secret, appId: ownApp, project: ownApp, deviceId: first.deviceId, file: await transport.read(ownDir, files[0]) });
      };
      const afterRestart = await open();
      assert.equal(afterRestart.counter, 2, "counter 2: it went on from its own file, with the sha GitHub listed");
      assert.deepEqual(keysOfState(afterRestart.plaintext), ["one", "two"]);

      // JavaScript opens the same store and is that device: same id, same secret, the stored token.
      const storage = memoryStorage();
      for (const [key, value] of Object.entries(JSON.parse(readFileSync(storageFile, "utf8")))) storage.setItem(key, value);
      const doc = new Y.Doc();
      const sync = new RepoSync({ appId: ownApp, project: ownApp, Y, doc, storage, backgroundSync: false });
      try {
        assert.equal(sync.settings.deviceId, first.deviceId);
        sync.start();
        while (sync.status().state === "syncing") await new Promise((resolve) => setTimeout(resolve, 50));
        doc.getMap("items").set("from-js", true);
        await sync.sync();
        assert.equal(sync.status().state, "ok", sync.status().message);
      } finally {
        sync.stop();
      }
      const afterTakeover = await open();
      assert.equal(afterTakeover.counter, 3, "JavaScript continued Go's counter");
      assert.deepEqual(keysOfState(afterTakeover.plaintext), ["from-js", "one", "two"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      await clearFolder(transport, ownDir);
    }
  });
});
