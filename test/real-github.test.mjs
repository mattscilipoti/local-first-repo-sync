// The same code against the real GitHub API, not the fake. The fake encodes what we believe GitHub does;
// this file checks that belief: status codes for conflicts, ETags, raw downloads, a 404 for a missing
// folder, history by date, two devices syncing through a real repository, and a state above 1 MB (one of
// the behaviours SPEC.md §6 lists as unverified).
//
// Opt-in only. It runs when both of these are set, and is skipped otherwise (as in CI):
//
//   REPO_SYNC_TEST_REPO   owner/name of a PRIVATE repository kept for this test, never one with real data
//   REPO_SYNC_TEST_TOKEN  a fine-grained token for that repository only, "Contents: Read and write"
//
// Run it with `npm run test:github`. It deliberately does not read GITHUB_TOKEN: the devices CLI uses that
// one, and a token set for real work must not quietly point this test at a real repository.
//
// Each run works in its own folders, integration/<time>-<random>[-transport|-large]/devices, and deletes
// its files at the end, so runs never see each other. An interrupted run leaves its folders behind; delete
// them by hand. The commits stay in the repository's history, which is why the repository must be one kept
// for testing. The secrets are random per run and never printed; the token is never printed either.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { RepoSync } from "../src/repo-sync.js";
import { GitHubTransport, gitBlobSha } from "../src/transports/github.js";
import { devicesDir, snapshotsOf } from "../src/names.js";
import { memoryStorage } from "./helpers.js";

const repo = process.env.REPO_SYNC_TEST_REPO;
const token = process.env.REPO_SYNC_TEST_TOKEN;
const skip = repo && token ? false : "set REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN to run against real GitHub";
// In a plain `node --test` a skip is right. Under `npm run test:github` it would look like a pass while
// checking nothing, so there a missing variable is an error.
if (skip && process.env.npm_lifecycle_event === "test:github") throw new Error(skip);

const APP = "repo-sync-it";
const run = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomHex(4)}`;
const project = `integration/${run}`;
const dir = devicesDir(project);
// The transport check gets its own project folder, in the same layout, so it never touches the devices' files.
const transportDir = devicesDir(`${project}-transport`);
// The large-state check gets its own too: the first sync test leaves a file under another key behind.
const largeProject = `${project}-large`;

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A 22-character secret (SPEC.md §2), random so nothing in this repository can read the test's files. */
function randomSecret() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}

function device(inProject = project) {
  const doc = new Y.Doc();
  const sync = new RepoSync({ appId: APP, project: inProject, Y, doc, storage: memoryStorage(), backgroundSync: false });
  const items = doc.getMap("items");
  return { sync, set: (key) => items.set(key, true), keys: () => [...items.keys()].sort() };
}

/** Join an existing project with a given secret, as opening a sync link and entering a token does. */
async function joinWith(d, secret, inProject = project) {
  assert.equal(d.sync.joinFromLink(`#${new URLSearchParams({ repo, project: inProject, secret })}`), true);
  await d.sync.connect({ repo, token });
}

describe("real GitHub", { skip }, () => {
  let transport;

  /** read() takes the entry list() gave for the file, at the same ref. */
  async function readFile(folder, name, { ref } = {}) {
    const entry = (await transport.list(folder, { ref })).files.find((file) => file.name === name);
    assert.ok(entry, `${name} is listed`);
    return transport.read(folder, entry);
  }

  before(async () => {
    transport = new GitHubTransport({ repo, token });
    // Even encrypted, test data does not belong in a public repository, and a public one is a sign the
    // variable points at the wrong repository. Stop before writing anything.
    const { private: isPrivate } = await transport.verify();
    assert.equal(isPrivate, true, `${repo} is public; this test only writes to a private repository`);
    assert.deepEqual((await transport.list(dir)).files, [], `${dir} already exists`);
  });

  after(async () => {
    if (!transport) return;
    // Clean up everything this run wrote, including files a failed test left behind.
    for (const folder of [dir, transportDir, devicesDir(largeProject)]) {
      const { files = [] } = await transport.list(folder);
      for (const file of files) await transport.remove(folder, file.name, { sha: file.sha, message: "integration test: clean up" });
    }
  });

  test("transport: list, write, conditional list, read, conflicts and remove behave as the fake does", async () => {
    const folder = transportDir;
    const name = "0123456789abcdef.bin";
    // No zero byte, and bytes Windows-1252 maps to multi-byte UTF-8: the contents API served such a file
    // converted to UTF-8 (2026-12-15), so this is the case a download must get exactly right.
    const bytes = new Uint8Array([2, 0xbd, 0x29, 0xda, 0x96, 0x80, 0xff, 0x7b]);

    assert.deepEqual(await transport.list(folder), { files: [], etag: null }, "a missing folder lists as empty");

    const { sha } = await transport.write(folder, name, bytes, { message: "integration test: create" });
    const listing = await transport.list(folder);
    assert.deepEqual(listing.files, [{ name, sha, size: bytes.length }]);
    assert.ok(listing.etag, "GitHub sends an ETag for a listing");
    assert.equal(sha, await gitBlobSha(bytes), "GitHub stored exactly the bytes sent");
    assert.deepEqual(await readFile(folder, name), bytes, "binary bytes survive the round trip");

    // RepoSync relies on this to skip downloading an unchanged listing.
    assert.deepEqual(await transport.list(folder, { etag: listing.etag }), { unchanged: true });

    // Ask GitHub, not this machine's clock, when the create happened, so clock skew cannot break the
    // history check below. Then wait past the one-second precision of commit dates.
    const createdAt = await transport.lastChanged(folder, name);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // R4: GitHub must refuse a write that does not name the current version.
    const second = await transport.write(folder, name, new Uint8Array([7]), { sha, message: "integration test: replace" });
    await assert.rejects(transport.write(folder, name, new Uint8Array([8]), { sha, message: "integration test: stale" }), {
      code: "conflict",
    });
    await assert.rejects(transport.write(folder, name, new Uint8Array([8]), { message: "integration test: no sha" }), {
      code: "conflict",
    });
    assert.deepEqual(await readFile(folder, name), new Uint8Array([7]), "a conflict overwrote nothing");

    // History (SPEC.md §6, optional; the CLI's `recover --at` uses it): the commit as of the first
    // write's date still holds the first bytes. GitHub dates have one-second precision, which is why
    // the replace above came at least a second after the create (see the wait before it).
    assert.ok(createdAt, "GitHub reports when the file last changed");
    const ref = await transport.commitAt(new Date(createdAt));
    assert.ok(ref, "a commit exists as of the first write");
    assert.deepEqual(await readFile(folder, name, { ref }), bytes, "the old version reads at its commit");
    assert.deepEqual((await transport.list(folder, { ref })).files.map((f) => f.name), [name]);

    await transport.remove(folder, name, { sha: second.sha, message: "integration test: delete" });
    assert.deepEqual((await transport.list(folder)).files, []);
  });

  test("RepoSync: two devices sync through a real repository, and a third with another key is reported", async () => {
    const a = device();
    await a.sync.connect({ repo, token });
    a.set("from-a");
    await a.sync.sync();
    assert.equal(a.sync.status().state, "ok");

    const b = device();
    const link = a.sync.syncLink("https://example.org/");
    assert.equal(b.sync.joinFromLink(link.slice(link.indexOf("#"))), true);
    await b.sync.connect({ repo, token });
    assert.deepEqual(b.keys(), ["from-a"], "b read a's file on its first round");

    b.set("from-b");
    await b.sync.sync();
    await a.sync.sync();
    assert.deepEqual(a.keys(), ["from-a", "from-b"]);
    assert.equal(snapshotsOf((await transport.list(dir)).files).length, 2, "one file per device");

    // A device that joined with a different secret writes a file the others cannot read (SPEC.md §5,
    // wrong-key); they must say so rather than ignore it.
    const c = device();
    await joinWith(c, randomSecret());
    c.set("from-c");
    await c.sync.sync();
    await a.sync.sync();
    assert.deepEqual(a.keys(), ["from-a", "from-b"], "nothing merged from the wrong key");
    assert.deepEqual(
      a.sync.unusableFiles().map((f) => f.outcome),
      ["wrong-key"],
    );
    assert.equal(a.sync.status().code, "other-device-key");

    for (const d of [a, b, c]) d.sync.stop();
  });

  test("RepoSync: a state above 1 MB writes and reads through GitHub (unverified in SPEC.md §6)", async () => {
    // Random text, so the file really is this size (about 1.5 MB, sent as about 2 MB of base64). GitHub's
    // contents API puts file content in its JSON only up to 1 MB; above that a download must ask for the
    // raw media type, as read() does. This checks that, and that the PUT of a body that size is accepted.
    const big = randomBytes(1_150_000).toString("base64");
    const secret = randomSecret();
    const a = device(largeProject);
    const b = device(largeProject);
    await joinWith(a, secret, largeProject);
    await joinWith(b, secret, largeProject);
    a.set(`big:${big}`);
    await a.sync.sync();
    assert.equal(a.sync.status().state, "ok", a.sync.status().message);
    await b.sync.sync();
    assert.ok(b.keys().includes(`big:${big}`), "b received the whole state");
    for (const d of [a, b]) d.sync.stop();
  });
});
