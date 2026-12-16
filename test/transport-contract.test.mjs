// What every transport must do (SPEC.md §6), checked here for GitHubTransport against the fake. A new
// host's transport should pass the same list before RepoSync is pointed at it.
import test from "node:test";
import assert from "node:assert/strict";
import { GitHubTransport, gitBlobSha } from "../src/transports/github.js";
import { FakeGitHub, TOKEN, REPO } from "../src/testing/fake-github.js";

const DIR = "test-app/devices";
const A = "0123456789abcdef.bin";
const B = "fedcba9876543210.bin";
const bytes = (...values) => new Uint8Array(values);

/** read() takes the entry list() gave for a file, at the same ref. */
async function readFile(transport, dir, name, { ref } = {}) {
  const entry = (await transport.list(dir, { ref })).files.find((file) => file.name === name);
  assert.ok(entry, `${name} is listed`);
  return transport.read(dir, entry);
}

function setup(options) {
  const github = new FakeGitHub(options);
  return { github, transport: new GitHubTransport({ repo: REPO, token: TOKEN, fetch: github.fetch }) };
}

test("transport: verify reports privacy and refuses a token that cannot write", async () => {
  assert.deepEqual(await setup().transport.verify(), { private: true });
  assert.deepEqual(await setup({ isPrivate: false }).transport.verify(), { private: false });
  await assert.rejects(setup({ push: false }).transport.verify(), { code: "read-only-token" });
});

test("transport: a directory that does not exist lists as empty", async () => {
  assert.deepEqual(await setup().transport.list(DIR), { files: [], etag: null });
});

test("transport: write creates, list shows it with a sha, read returns the same bytes", async () => {
  const { transport } = setup();
  const { sha } = await transport.write(DIR, A, bytes(1, 2, 3), { message: "create" });
  const listing = await transport.list(DIR);
  assert.deepEqual(listing.files, [{ name: A, sha, size: 3 }]);
  assert.ok(listing.etag);
  assert.deepEqual(await readFile(transport, DIR, A), bytes(1, 2, 3));
});

test("transport: a file's sha is git's blob id, and downloads are checked against it", async () => {
  // Expected values from `git hash-object --stdin`.
  assert.equal(await gitBlobSha(new Uint8Array()), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  assert.equal(await gitBlobSha(new TextEncoder().encode("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(await gitBlobSha(new Uint8Array(256).map((_, i) => i)), "c86626638e0bc8cf47ca49bb1525b40e9737ee64");
  const { transport } = setup();
  const { sha } = await transport.write(DIR, A, bytes(2, 0xbd, 0x29, 0x96, 0x80, 0xff), { message: "create" });
  assert.equal(sha, "42a7e0339ad666cde05fe29fcc8171eb3b41cd58", "the write reports git's id for the bytes");
  await assert.rejects(transport.read(DIR, { name: A, sha: "0".repeat(40) }), { code: "not-found" });
});

test("transport: bytes with no zero byte come back exactly (GitHub's contents API converts them as text)", async () => {
  // The real failure of 2026-12-15: an encrypted file with no 0x00 byte, served by the contents API as
  // Windows-1252 converted to UTF-8. The fake does the same, so this fails if reads go back to it.
  const { transport } = setup();
  const original = bytes(2, 0xbd, 0x29, 0xda, 0x96, 0x80, 0xff, 0x7b);
  await transport.write(DIR, A, original, { message: "create" });
  assert.deepEqual(await readFile(transport, DIR, A), original);
});

test("transport: a listing with the last etag is unchanged until something is written", async () => {
  const { github, transport } = setup();
  await transport.write(DIR, A, bytes(1), { message: "create" });
  const { etag } = await transport.list(DIR);
  const before = github.calls.length;
  assert.deepEqual(await transport.list(DIR, { etag }), { unchanged: true });
  assert.equal(github.calls.at(-1).etag, etag, "the etag was sent as If-None-Match");
  assert.equal(github.calls.length, before + 1);
  await transport.write(DIR, B, bytes(2), { message: "another" });
  assert.equal((await transport.list(DIR, { etag })).files.length, 2);
});

test("transport: replacing needs the current sha; a stale or missing one is a conflict (R4)", async () => {
  const { transport } = setup();
  const first = await transport.write(DIR, A, bytes(1), { message: "create" });
  const second = await transport.write(DIR, A, bytes(2), { sha: first.sha, message: "replace" });
  assert.notEqual(second.sha, first.sha);
  await assert.rejects(transport.write(DIR, A, bytes(3), { sha: first.sha, message: "stale" }), { code: "conflict" });
  await assert.rejects(transport.write(DIR, A, bytes(3), { message: "no sha" }), { code: "conflict" });
  await assert.rejects(transport.write(DIR, B, bytes(3), { sha: first.sha, message: "sha for a new file" }), {
    code: "conflict",
  });
  assert.deepEqual(await readFile(transport, DIR, A), bytes(2), "nothing was overwritten by a conflict");
});

test("transport: remove deletes at the current sha only", async () => {
  const { transport } = setup();
  const { sha } = await transport.write(DIR, A, bytes(1), { message: "create" });
  await assert.rejects(transport.remove(DIR, A, { sha: "wrong", message: "delete" }));
  await transport.remove(DIR, A, { sha, message: "delete" });
  assert.deepEqual((await transport.list(DIR)).files, []);
});

test("transport: directories are independent", async () => {
  const { transport } = setup();
  await transport.write("one/devices", A, bytes(1), { message: "one" });
  await transport.write("two/devices", A, bytes(2), { message: "two" });
  assert.deepEqual(await readFile(transport, "one/devices", A), bytes(1));
  assert.deepEqual(await readFile(transport, "two/devices", A), bytes(2));
});

test("transport history: a date finds its commit, and list and read work as of it", async () => {
  const { github, transport } = setup();
  let now = "2026-11-20T10:00:00Z";
  github.now = () => new Date(now);
  const first = await transport.write(DIR, A, bytes(1), { message: "old" });
  now = "2026-11-21T10:00:00Z";
  await transport.write(DIR, A, bytes(2), { sha: first.sha, message: "new" });
  await transport.write(DIR, B, bytes(9), { message: "later file" });
  const ref = await transport.commitAt(new Date("2026-11-20T23:00:00Z"));
  assert.ok(ref);
  assert.deepEqual((await transport.list(DIR, { ref })).files.map((f) => f.name), [A]);
  assert.deepEqual(await readFile(transport, DIR, A, { ref }), bytes(1));
  assert.equal(await transport.commitAt(new Date("2026-01-01T00:00:00Z")), null);
  assert.equal(await transport.lastChanged(DIR, A), "2026-11-21T10:00:00.000Z");
});

test("transport: a repository with no commits reads as nothing published, and the first write works", async () => {
  // A new user's first device writes into a repository just created, often with no commits at all.
  // GitHub answers such a repository differently (409 from the commits API); this is what that means here.
  const { transport } = setup({ noCommits: true });
  assert.deepEqual(await transport.verify(), { private: true });
  assert.deepEqual(await transport.list(DIR), { files: [], etag: null });
  assert.equal(await transport.commitAt(new Date()), null, "no commit at or before any date");
  assert.equal(await transport.lastChanged(DIR, A), null);
  await transport.write(DIR, A, bytes(1, 2, 3), { message: "first commit" });
  assert.deepEqual(await readFile(transport, DIR, A), bytes(1, 2, 3));
  assert.ok(await transport.commitAt(new Date()), "the first write made a commit");
});

test("transport: host errors come back as stable codes", async () => {
  const offline = setup();
  offline.github.offline = true;
  await assert.rejects(offline.transport.list(DIR), { code: "network", kind: "network" });
  const limited = setup();
  limited.github.rateLimited = true;
  await assert.rejects(limited.transport.list(DIR), { code: "rate-limited", status: 403 });
  const revoked = setup();
  revoked.github.token = "github_pat_" + "z".repeat(30);
  await assert.rejects(revoked.transport.verify(), { code: "token-rejected", status: 401 });
  const elsewhere = new GitHubTransport({ repo: "me/other", token: TOKEN, fetch: new FakeGitHub().fetch });
  await assert.rejects(elsewhere.verify(), { code: "not-found", status: 404 });
});

test("transport: a RepoSync can be given another transport", async () => {
  const { RepoSync } = await import("../src/repo-sync.js");
  const Y = await import("yjs");
  const github = new FakeGitHub();
  const made = [];
  const sync = new RepoSync({
    appId: "test-app",
    Y,
    doc: new Y.Doc(),
    storage: { map: new Map(), getItem(k) { return this.map.get(k) ?? null; }, setItem(k, v) { this.map.set(k, String(v)); }, removeItem(k) { this.map.delete(k); } },
    backgroundSync: false,
    createTransport: (options) => {
      made.push(options.repo);
      return new GitHubTransport({ ...options, fetch: github.fetch });
    },
  });
  await sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(sync.status().state, "ok");
  assert.ok(made.length > 0 && made.every((repo) => repo === REPO));
  assert.equal(github.files.size, 1);
});
