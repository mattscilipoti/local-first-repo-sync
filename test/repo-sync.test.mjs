// RepoSync against the fake GitHub. Ported from Squirrel Tracks' github-sync.test.cjs (commit 3301357);
// tests of the removed folder migration are gone, and the SPEC.md §9 items it did not cover are added
// at the end. Each test names the rules it checks where the spec numbers them.
import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { RepoSync } from "../src/repo-sync.js";
import { FakeGitHub, TOKEN, REPO } from "../src/testing/fake-github.js";
import { buildRecoveryRecord, parseRecoveryRecord, recoveryRecordToJSON, recoveryRecordToText, wrapBackup, unwrapBackup } from "../src/recovery.js";
import * as format from "../src/format.js";
import { APP, SECRET_X, SECRET_Y, SECRET_Z, device, join, linkFor, memoryStorage, seedOwnFile } from "./helpers.js";

/** The counter inside a device's file in the fake repository, opened with that device's key. */
async function counterIn(github, d, name) {
  const { secret, project } = d.sync.settings;
  const file = new Uint8Array(github.files.get(name).bytes);
  return (await format.open({ secret, appId: APP, project, deviceId: name.slice(0, 16), file })).counter;
}

/** The highest counter reader has stored for writer's device (the <appId>:highest-counters entry). */
const highestRemembered = (reader, writer) => {
  const { repo, project } = reader.sync.settings;
  const { datasets } = JSON.parse(reader.storage.getItem(`${APP}:highest-counters`));
  return datasets.find((d) => d.repo === repo && d.project === project).highest[writer.sync.settings.deviceId];
};

test("connecting checks the repository and token and reports a public repo", async () => {
  const a = device(new FakeGitHub());
  assert.deepEqual(await a.sync.connect({ repo: REPO, token: TOKEN }), { private: true });
  assert.equal(a.sync.isConfigured(), true);
  assert.equal(a.sync.status().state, "ok");
  const publicRepo = device(new FakeGitHub({ isPrivate: false }));
  assert.deepEqual(await publicRepo.sync.connect({ repo: REPO, token: TOKEN }), { private: false });
});

test("connecting rejects bad input, bad tokens, unknown repos and read-only tokens", async () => {
  const a = device(new FakeGitHub());
  await assert.rejects(a.sync.connect({ repo: "nonsense", token: TOKEN }), { code: "invalid-repo" });
  await assert.rejects(a.sync.connect({ repo: REPO, token: "short" }), { code: "invalid-token" });
  await assert.rejects(a.sync.connect({ repo: REPO, token: "github_pat_" + "b".repeat(30) }), {
    code: "token-rejected",
    message: /rejected the access token/,
  });
  await assert.rejects(a.sync.connect({ repo: "me/other", token: TOKEN }), { code: "not-found" });
  await assert.rejects(device(new FakeGitHub({ push: false })).sync.connect({ repo: REPO, token: TOKEN }), {
    code: "read-only-token",
    message: /Contents: Read and write/,
  });
  assert.equal(a.sync.isConfigured(), false, "nothing is saved after a failed connect");
});

test("an app id is required, and the default project is the app id", () => {
  assert.throws(() => new RepoSync({ storage: memoryStorage() }), /appId/);
  assert.throws(() => new RepoSync({ appId: "Bad App", storage: memoryStorage() }), /appId/);
  const a = device(new FakeGitHub());
  assert.equal(a.sync.dir, `${APP}/devices`);
});

test("a device's data is published encrypted in format v2, not as readable text", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("Secret project name", "2026-11-22");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(github.files.size, 1);
  const [{ bytes }] = [...github.files.values()];
  assert.equal(bytes[0], 2);
  assert.equal(bytes.includes(Buffer.from("Secret project name")), false);
  assert.equal(bytes.toString("latin1").includes("2026-11-22"), false);
});

test("devices that are never open together converge through the repository (§9.2)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  a.set("writing");
  a.set("memo", "from A");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b); // B arrives later and receives A's data
  assert.deepEqual(b.keys(), ["memo", "writing"]);
  assert.equal(b.get("memo"), "from A");
  b.set("reading"); // B edits while A is closed
  await b.sync.sync();
  await a.sync.sync(); // A opens later
  assert.deepEqual(a.keys(), ["memo", "reading", "writing"]);
});

test("the first device publishes into a repository with no commits, and a second joins", async () => {
  const github = new FakeGitHub({ noCommits: true });
  const a = device(github);
  const b = device(github);
  a.set("first");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.status().state, "ok", a.sync.status().message);
  assert.equal(github.files.size, 1, "the first write made the repository's first commit");
  await join(a, b);
  assert.deepEqual(b.keys(), ["first"]);
});

test("edits made on two devices at once are merged (§9.2)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  a.set("one");
  b.set("two");
  b.set("notes", "b's notes");
  await a.sync.sync();
  await b.sync.sync();
  await a.sync.sync();
  for (const d of [a, b]) {
    assert.deepEqual(d.keys(), ["notes", "one", "two"]);
    assert.equal(d.get("notes"), "b's notes");
  }
});

test("a new device with its own data publishes it for the others", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const b = device(github);
  b.set("only on B");
  await join(a, b);
  await a.sync.sync();
  assert.deepEqual(a.keys(), ["only on B"]);
});

test("an idle round downloads nothing and writes nothing (§9.3, R8)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const puts = github.count("PUT", /./);
  const downloads = github.calls.filter((c) => c.download).length;
  github.calls.length = 0;
  await a.sync.sync();
  await a.sync.sync();
  assert.equal(github.count("PUT", /./), 0);
  assert.equal(puts, 1);
  assert.equal(github.calls.filter((c) => c.download).length, 0);
  assert.equal(downloads, 0, "our own file was never downloaded");
  assert.equal(github.calls[1].etag, '"v1"', "later checks are conditional");
});

test("changes that came from the repository are not pushed back (§9.3, R8)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  a.set("three");
  await a.sync.sync();
  const before = github.count("PUT", /./);
  await b.sync.sync();
  assert.equal(b.sync.hasUnpublishedChanges, false);
  await b.sync.sync();
  assert.equal(github.count("PUT", /./), before);
});

test("two tabs of one device recover from a stale file version (§9.4, R4)", async () => {
  const github = new FakeGitHub();
  const storage = memoryStorage();
  const tab1 = device(github, { storage });
  await tab1.sync.connect({ repo: REPO, token: TOKEN });
  const tab2 = device(github, { storage });
  await tab2.sync.start();
  tab1.set("one");
  tab2.set("two");
  await tab1.sync.sync(); // tab1 writes the shared file
  await tab2.sync.sync(); // tab2's version is stale, so it merges and retries
  await tab1.sync.sync();
  assert.deepEqual(tab1.keys(), ["one", "two"]);
  assert.deepEqual(tab2.keys(), ["one", "two"]);
  assert.equal(tab2.sync.status().state, "ok");
});

test("a second stale-version failure ends the round without writing again (§9.4, R4)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  a.set("edit");
  let puts = 0;
  a.interceptFetch((url, init, realFetch) => {
    if (init.method === "PUT") {
      puts++;
      return Promise.resolve(new Response("{}", { status: 409 }));
    }
    return realFetch(url, init);
  });
  await a.sync.sync();
  assert.equal(puts, 2, "one retry, no loop");
  assert.equal(a.sync.status().state, "error");
  assert.equal(a.sync.hasUnpublishedChanges, true, "local state is kept for the next round");
});

test("a device with a different key cannot read the data and says so", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const stranger = device(github);
  stranger.sync.joinFromLink(linkFor(SECRET_X)); // a different key
  await stranger.sync.connect({ repo: REPO, token: TOKEN });
  assert.deepEqual(stranger.keys(), []);
  const status = stranger.sync.status();
  assert.equal(status.state, "error");
  assert.match(status.message, /could not be (decrypted|read)/);
});

test("a new device cannot invent its own key for a repository that already has data (§9.8, R5)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const b = device(github);
  await assert.rejects(b.sync.connect({ repo: REPO, token: TOKEN }), {
    code: "repo-has-data",
    message: /already holds data from another device.*sync link/s,
  });
  assert.equal(b.sync.settings, null, "nothing was saved, so no mismatched key exists");
  assert.equal(github.files.size, 1, "and nothing was written to the repository");
});

test("a device that set up with the wrong key recovers by joining with the right link (R3)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  a.set("from A");
  b.set("from B");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await seedOwnFile(github, b, SECRET_Y); // B went its own way earlier
  b.sync.joinFromLink(linkFor(SECRET_Y));
  await b.sync.connect({ repo: REPO, token: TOKEN });
  await a.sync.sync();
  assert.equal(a.sync.status().state, "error");
  assert.equal(b.sync.status().state, "error");

  b.sync.disconnect(); // what the user does, then opens A's link
  await join(a, b);
  // B's own file is unreadable under A's key: it is held, not silently overwritten.
  assert.equal(b.sync.status().state, "own-file-unreadable");
  const before = [...github.files.values()].map((f) => f.sha).sort();
  await b.sync.sync();
  assert.deepEqual([...github.files.values()].map((f) => f.sha).sort(), before);
  await b.sync.replaceOwnFile(); // the user's explicit choice
  await a.sync.sync();
  for (const d of [a, b]) {
    assert.equal(d.sync.status().state, "ok");
    assert.deepEqual(d.keys(), ["from A", "from B"]);
  }
});

test("joining from a link keeps the token and app id out of the link and asks for a token", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const link = a.sync.syncLink("https://example.org/app/");
  assert.match(link, new RegExp(`^https://example\\.org/app/#repo=me%2Fsync-data&project=${APP}&secret=`));
  assert.equal(link.includes(TOKEN), false);

  const b = device(github);
  assert.equal(b.sync.joinFromLink(link.slice(link.indexOf("#"))), true, "the #... part alone");
  assert.equal(device(github).sync.joinFromLink(link), true, "or the whole link");
  assert.equal(b.sync.needsToken(), true);
  assert.equal(b.sync.isConfigured(), false);
  assert.equal(b.sync.status().state, "needs-token");
  assert.equal(b.sync.settings.secret, a.sync.settings.secret);
  const secret = a.sync.settings.secret;
  for (const hash of [
    "",
    "#repo=nope",
    "#repo=me/x&secret=short",
    "#other=1",
    `#github=${REPO}&secret=${secret}`, // the old v1 link form
    `#repo=${REPO}&secret=${secret}&host=gitlab`, // a host this version does not support
    `#repo=${REPO}&secret=${secret}x`, // 23 characters
  ])
    assert.equal(b.sync.joinFromLink(hash), false, hash);
});

test("disconnecting forgets the repository, key and token but not the data", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  a.sync.disconnect();
  assert.equal(a.sync.settings, null);
  assert.equal(a.sync.status().state, "not-set-up");
  assert.equal(a.storage.getItem(`${APP}:sync-connection`), null);
  assert.deepEqual(a.keys(), ["writing"]);
  a.set("more");
  const puts = github.count("PUT", /./);
  await a.sync.sync();
  assert.equal(github.count("PUT", /./), puts, "stopped syncing");
});

test("offline, rate-limited and token-rejected are reported distinctly and recover on their own (§9.9)", async () => {
  const github = new FakeGitHub();
  let clock = Date.now();
  const a = device(github, { now: () => new Date(clock) });
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  github.offline = true;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "offline");

  github.offline = false;
  github.rateLimited = true;
  await a.sync.sync();
  assert.deepEqual([a.sync.status().state, a.sync.status().code], ["error", "rate-limited"]);
  assert.match(a.sync.status().message, /rate limit/);

  github.rateLimited = false;
  clock += 60_000; // the device waits before asking again (see the rate-limit test below)
  github.token = "github_pat_" + "z".repeat(30); // revoked on GitHub's side
  await a.sync.sync();
  assert.equal(a.sync.status().code, "token-rejected");

  github.token = TOKEN;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "ok");
  assert.deepEqual(a.keys(), ["writing"], "no local data was lost");
});

test("edits made while offline are published once the connection returns", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  github.offline = true;
  a.set("four");
  await a.sync.sync();
  assert.equal(a.sync.hasUnpublishedChanges, true);
  github.offline = false;
  await a.sync.sync();
  assert.equal(a.sync.hasUnpublishedChanges, false);
  const b = device(github);
  await join(a, b);
  assert.deepEqual(b.keys(), ["four"]);
});

test("a tampered file is reported as damaged instead of corrupting the data (§9.5)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const [name, file] = [...github.files][0];
  const bytes = Buffer.from(file.bytes);
  bytes[bytes.length - 1] ^= 0xff;
  github.files.set(name, { sha: "tampered", bytes });
  github.version++;
  const b = device(github);
  await join(a, b);
  assert.deepEqual(b.keys(), []);
  assert.deepEqual([b.sync.status().state, b.sync.status().code], ["error", "damaged-file"]);
});

test("a device keeps its id across a disconnect, so rejoining reuses its file name", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const id = a.sync.settings.deviceId;
  const link = a.sync.syncLink("https://example.org/");
  a.sync.disconnect();
  a.sync.joinFromLink(link.slice(link.indexOf("#")));
  assert.equal(a.sync.settings.deviceId, id);
});

test("moving a device to another repository starts a new key and leaves the old repo alone", async () => {
  const prod = new FakeGitHub({ repo: "me/prod" });
  const dev = new FakeGitHub({ repo: "me/dev" });
  const route = { fetch: (url, init) => (url.includes("/repos/me/dev") ? dev : prod).fetch(url, init) };
  const d = device(route);
  d.set("writing");
  await d.sync.connect({ repo: "me/prod", token: TOKEN });
  const prodSecret = d.sync.settings.secret;
  const deviceId = d.sync.settings.deviceId;
  await d.sync.connect({ repo: "me/dev", token: TOKEN });
  assert.notEqual(d.sync.settings.secret, prodSecret, "a different repository gets its own key");
  assert.equal(d.sync.settings.deviceId, deviceId, "the device keeps its identity");
  assert.equal(d.sync.settings.repo, "me/dev");
  assert.equal(dev.files.size, 1, "local data was published to the new repository");
  assert.equal(prod.files.size, 1, "the old repository is left as it was");
});

test("reconnecting to the same repository keeps its key", async () => {
  const a = device(new FakeGitHub());
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const secret = a.sync.settings.secret;
  await a.sync.connect({ repo: REPO, token: TOKEN }); // e.g. pasting a renewed token
  assert.equal(a.sync.settings.secret, secret);
});

test("a newer-version file is never read as ours or overwritten (§9.6, R3)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const name = `${a.sync.settings.deviceId}.bin`;
  const file = github.files.get(name);
  file.bytes = Uint8Array.from(file.bytes);
  file.bytes[0] = 3;
  file.sha = "newer-sha";
  github.version++;
  a.set("more");
  await a.sync.sync();
  assert.deepEqual([a.sync.status().state, a.sync.status().code], ["needs-app-update", "own-file-newer"]);
  assert.equal(github.files.get(name).sha, "newer-sha", "left alone");
  await a.sync.replaceOwnFile(); // not allowed for a newer file
  assert.equal(github.files.get(name).sha, "newer-sha");
});

test("last push, pull and local change are tracked separately", async () => {
  const a = device(new FakeGitHub());
  assert.equal(a.sync.lastPush, null);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.ok(a.sync.lastPull && a.sync.lastPush);
  assert.equal(a.sync.lastLocalChange, null);
  a.set("edit");
  assert.ok(a.sync.lastLocalChange);
});

test("the own-file message says whether this device's key or the file is at fault", async () => {
  const github = new FakeGitHub();
  const b = device(github);
  const a = device(github);
  b.sync.joinFromLink(linkFor(SECRET_X));
  await b.sync.connect({ repo: REPO, token: TOKEN }); // B's file under X
  await seedOwnFile(github, a, SECRET_Z); // A's file under Z (written before R13 would have held it)
  a.sync.joinFromLink(linkFor(SECRET_Z));
  await a.sync.connect({ repo: REPO, token: TOKEN });

  // B moves to a third key: it can read nothing, its own file included.
  b.sync.joinFromLink(linkFor(SECRET_Y), { replaceConnection: true });
  await b.sync.sync();
  let status = b.sync.status();
  assert.equal(status.state, "own-file-unreadable");
  assert.equal(status.canReplace, false);
  assert.equal(status.code, "key-mismatch");

  // B takes A's key: A's file reads, only B's own old file is stale.
  b.sync.joinFromLink(linkFor(SECRET_Z), { replaceConnection: true });
  await b.sync.sync();
  status = b.sync.status();
  assert.equal(status.canReplace, true);
  assert.equal(status.code, "own-file-old-key");

  // A, meanwhile, can read itself but not B's file. With only its own file to go by, it cannot tell which
  // key is wrong, and says so.
  await a.sync.sync();
  assert.equal(a.sync.status().code, "keys-differ");
  // Once a third device shares A's key, A's key agrees with someone: it blames B's file.
  const c = device(github);
  await join(a, c);
  await a.sync.sync();
  assert.equal(a.sync.status().code, "other-device-key");
});

test("an app can replace the text of any message, keyed by its code", async () => {
  const github = new FakeGitHub();
  const sync = new RepoSync({
    appId: APP,
    Y,
    doc: new Y.Doc(),
    storage: memoryStorage(),
    fetch: github.fetch,
    backgroundSync: false,
    messages: { ok: "Alles synchron", "invalid-repo": "Bitte owner/name eingeben." },
  });
  await assert.rejects(sync.connect({ repo: "x", token: TOKEN }), { message: "Bitte owner/name eingeben." });
  await sync.connect({ repo: REPO, token: TOKEN });
  assert.deepEqual(sync.status(), { state: "ok", code: "ok", message: "Alles synchron" });
});

test("a record does not replace a different connection unless asked; asked, it resumes syncing with the saved token", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  b.sync.joinFromLink(linkFor(SECRET_Y)); // a different secret
  await b.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(b.sync.isRunning(), true);
  const record = buildRecoveryRecord(a.sync.settings, { appId: APP });

  // By default the device keeps its connection: restoring over it is usually a mistake.
  assert.throws(() => b.sync.joinFromRecord(record), { code: "record-replaces-connection" });
  assert.equal(b.sync.settings.secret, SECRET_Y, "the connection was not touched");
  assert.equal(b.sync.isRunning(), true, "and it is still syncing");

  // Confirmed (B's key is the wrong one), it switches and restarts with the token it has.
  b.sync.joinFromRecord(record, { replaceConnection: true });
  assert.equal(b.sync.settings.secret, a.sync.settings.secret);
  assert.equal(b.sync.isRunning(), true, "sync was restarted after the key changed");

  // The record it already uses is not a replacement, and a device with no connection needs no confirming.
  assert.equal(b.sync.joinFromRecord(record), true);
  b.sync.disconnect();
  assert.equal(b.sync.joinFromRecord(record), true);
  b.sync.stop();
});

test("a failed confirmed replace does not leave the replace permission behind", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  b.set("mine");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await seedOwnFile(github, b, SECRET_Y);
  b.sync.joinFromLink(linkFor(SECRET_Y));
  await b.sync.connect({ repo: REPO, token: TOKEN });
  b.sync.disconnect();
  await join(a, b);
  assert.equal(b.sync.status().state, "own-file-unreadable");

  const bName = `${b.sync.settings.deviceId}.bin`;
  const sha = github.files.get(bName).sha;
  b.interceptFetch((url, init, realFetch) =>
    init.method === "PUT" ? Promise.resolve(new Response("{}", { status: 500 })) : realFetch(url, init),
  );
  await b.sync.replaceOwnFile(); // the write fails
  b.restoreFetch();
  b.set("later edit");
  github.version++; // force a fresh listing, so the round sees its own unreadable file again
  await b.sync.sync();
  assert.equal(github.files.get(bName).sha, sha, "a later round did not overwrite the file without being asked again");
  assert.equal(b.sync.status().state, "own-file-unreadable");
});

test("a file already found unusable is reported but not downloaded again", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  const name = `${a.sync.settings.deviceId}.bin`;
  const file = github.files.get(name);
  file.bytes = Uint8Array.from(file.bytes);
  file.bytes[0] = 3; // written by a newer format version
  github.version++;
  // Only A's file is downloaded by B (B never downloads its own), so every blob fetch here is A's.
  const downloads = () => github.calls.filter((c) => c.download).length;

  const before = downloads(); // B fetched the good version while joining
  await b.sync.sync();
  const first = downloads();
  assert.equal(first, before + 1);
  const isNewer = () => b.sync.unusableFiles().some((f) => f.name === name && f.outcome === "newer");
  assert.equal(isNewer(), true);
  for (const key of ["one", "two"]) {
    b.set(key); // B's own push changes the listing, so the next pull relists
    await b.sync.sync();
  }
  assert.equal(downloads(), first, "not fetched again");
  assert.equal(isNewer(), true, "still reported");

  file.bytes = Uint8Array.from(file.bytes);
  file.bytes[file.bytes.length - 1] ^= 1; // a new version of the file (new bytes, so a new sha) is looked at again
  github.version++;
  await b.sync.sync();
  assert.equal(downloads(), first + 1);
});

test("a project folder keeps files apart, travels in the link and the recovery record", async () => {
  const github = new FakeGitHub({ project: "shared/notes" });
  const a = device(github, { project: "shared/notes" });
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.dir, "shared/notes/devices");
  assert.equal(github.files.size, 1, "written under the project folder");

  // A device that joins by link lands in the same folder and sees the data.
  const b = device(github);
  await join(a, b);
  assert.equal(b.sync.settings.project, "shared/notes");
  assert.deepEqual(b.keys(), ["writing"]);

  // The record names the project, and restoring from it picks the project back up.
  const record = buildRecoveryRecord(a.sync.settings, { appId: APP });
  assert.equal(record.project, "shared/notes");
  const c = device(github);
  c.sync.joinFromRecord(parseRecoveryRecord(recoveryRecordToJSON(record)));
  assert.equal(c.sync.settings.project, "shared/notes");
  assert.equal(parseRecoveryRecord(recoveryRecordToText(record)).project, "shared/notes");
});

test("a device on the repository root uses devices/, and bad folder names are refused", async () => {
  const github = new FakeGitHub({ project: "" });
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN, project: "" });
  assert.equal(a.sync.dir, "devices");
  assert.equal(a.sync.settings.project, "");
  assert.doesNotMatch(a.sync.syncLink("https://example.org/"), /project/);
  assert.equal(buildRecoveryRecord(a.sync.settings, { appId: APP }).project, "");
  await assert.rejects(a.sync.connect({ repo: REPO, token: TOKEN, project: "../x" }), { code: "invalid-project" });
  assert.equal(a.sync.joinFromLink(linkFor("s".repeat(22), { project: "../x" })), false);
});

test("a new device uses the app's folder without being asked", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.settings.project, APP);
  assert.equal(a.sync.dir, `${APP}/devices`);
  assert.match(a.sync.syncLink("https://example.org/"), new RegExp(`project=${APP}`));
  assert.equal(github.files.size, 1);
});

test("a fresh browser restores everything from the saved record and a replacement token", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  a.set("reading");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  // The user saved the record (as text, the way a password manager holds it) and then lost every
  // browser. The old token is revoked; a new one is made.
  const saved = recoveryRecordToText(buildRecoveryRecord(a.sync.settings, { appId: APP }));
  github.token = "github_pat_" + "r".repeat(30);

  const fresh = device(github); // a new browser: no settings, no data
  assert.equal(fresh.sync.settings, null);
  fresh.sync.joinFromRecord(parseRecoveryRecord(saved));
  assert.equal(fresh.sync.needsToken(), true, "the record carries no token");
  await fresh.sync.connect({ repo: REPO, token: github.token });
  assert.equal(fresh.sync.status().state, "ok");
  assert.deepEqual(fresh.keys(), ["reading", "writing"]);
  assert.equal(github.files.size, 2, "its own file was added; nothing else changed");
});

test("a plaintext backup restores without the sync secret", () => {
  const a = device(new FakeGitHub());
  a.set("writing");
  const file = wrapBackup(Y.encodeStateAsUpdate(a.doc), { app: APP, version: "test" });
  const fresh = device(new FakeGitHub()); // never synced: no secret, no repository
  assert.equal(fresh.sync.settings, null);
  const { meta, state } = unwrapBackup(file);
  assert.ok(meta.createdAt);
  Y.applyUpdate(fresh.doc, state);
  assert.deepEqual(fresh.keys(), ["writing"]);
});

// ── SPEC.md §9 items the Squirrel Tracks suite did not cover ────────────────

test("wrong key, tampered and swapped files are told apart and none is overwritten (§9.5, R3)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const b = device(github);
  await join(a, b);
  const aName = `${a.sync.settings.deviceId}.bin`;

  // A file under another key fails the key check: wrong-key.
  const other = device(github);
  await seedOwnFile(github, other, SECRET_X);
  other.sync.joinFromLink(linkFor(SECRET_X));
  await other.sync.connect({ repo: REPO, token: TOKEN });
  // A's file copied under a third device's name: the key check matches, the AAD does not.
  github.files.set("00000000000000ff.bin", { ...github.files.get(aName), sha: "swapped" });
  github.version++;
  await b.sync.sync();
  const outcomes = Object.fromEntries(b.sync.unusableFiles().map((f) => [f.name, f.outcome]));
  assert.equal(outcomes[`${other.sync.settings.deviceId}.bin`], "wrong-key");
  assert.equal(outcomes["00000000000000ff.bin"], "damaged");
  const bName = `${b.sync.settings.deviceId}.bin`;
  const othersBefore = [...github.files].filter(([name]) => name !== bName).map(([name, f]) => [name, f.sha]);
  b.set("more");
  await b.sync.sync();
  for (const [name, sha] of othersBefore) assert.equal(github.files.get(name).sha, sha, `${name} was not touched`);
});

test("a v1 file or other non-v2 bytes in the folder are reported as malformed and left alone", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  github.files.set("1111111111111111.bin", { sha: "v1", bytes: Buffer.from([1, ...new Array(40).fill(7)]) });
  github.version++;
  await a.sync.sync();
  assert.deepEqual(a.sync.unusableFiles(), [{ name: "1111111111111111.bin", outcome: "malformed" }]);
  assert.equal(a.sync.status().code, "malformed-file");
  assert.equal(github.files.get("1111111111111111.bin").sha, "v1");
});

test("two apps sharing one repository in different projects neither read nor touch each other's files (§9.7, R1)", async () => {
  const github = new FakeGitHub({ project: "notes" });
  const notes = device(github, { appId: "notes" });
  const tasks = device(github, { appId: "tasks" });
  notes.set("a note");
  tasks.set("a task");
  await notes.sync.connect({ repo: REPO, token: TOKEN });
  await tasks.sync.connect({ repo: REPO, token: TOKEN }); // not refused: its own project is empty (R5)
  assert.equal(github.folder("notes/devices").size, 1);
  assert.equal(github.folder("tasks/devices").size, 1);
  await notes.sync.sync();
  await tasks.sync.sync();
  assert.deepEqual(notes.keys(), ["a note"]);
  assert.deepEqual(tasks.keys(), ["a task"]);
  assert.notEqual(notes.sync.settings.secret, tasks.sync.settings.secret);
  assert.equal(github.calls.some((c) => c.method === "PUT" && c.path.includes("notes/devices") && c.path.includes(tasks.sync.settings.deviceId)), false);

  // Even with the same secret, a file moved into the other app's folder does not open (the AAD binds appId and project).
  const moved = github.folder("notes/devices").get(`${notes.sync.settings.deviceId}.bin`);
  const opened = await format.open({
    secret: notes.sync.settings.secret,
    appId: "tasks",
    project: "tasks",
    deviceId: notes.sync.settings.deviceId,
    file: new Uint8Array(moved.bytes),
  });
  assert.equal(opened.outcome, "wrong-key");
});

test("a recovery record for another app is refused before it is used (R9)", () => {
  const a = device(new FakeGitHub());
  const record = buildRecoveryRecord({ repo: REPO, project: APP, secret: SECRET_X }, { appId: "other-app" });
  assert.throws(() => a.sync.joinFromRecord(record), { code: "record-wrong-app" });
  assert.throws(() => a.sync.joinFromRecord({ ...record, app: APP, format: { ...record.format, kdf: "PBKDF2-SHA256" } }), {
    code: "record-invalid",
  });
  assert.throws(() => a.sync.joinFromRecord({ schema: "local-first-recovery/1" }), { code: "record-unsupported" });
  assert.equal(a.sync.settings, null, "nothing was saved");
});

test("a new secret's first write re-lists and stops if another device published meanwhile (§9.8, R6, R7)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  // Both start in an empty repository; A's first round is held so B can publish in between.
  a.set("from A");
  let holdA = true;
  let releaseA;
  a.interceptFetch(async (url, init, realFetch) => {
    // Hold A's first listing after it saved its new secret, i.e. the pull of its first round.
    if (holdA && init.method === "GET" && url.endsWith(`/contents/${APP}/devices`) && a.sync.settings) {
      holdA = false;
      await new Promise((resolve) => (releaseA = resolve));
    }
    return realFetch(url, init);
  });
  const aConnect = a.sync.connect({ repo: REPO, token: TOKEN });
  for (let i = 0; !releaseA; i++) {
    assert.ok(i < 1000, "A's first round never reached its listing");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  b.set("from B");
  await b.sync.connect({ repo: REPO, token: TOKEN }); // B wins the race and writes first
  releaseA();
  await aConnect;
  assert.equal(a.sync.status().code, "repo-has-data", "A did not write under its own new key");
  assert.equal(github.files.size, 1);
  assert.equal(a.sync.settings.newSecretUnwritten, true);
});

test("every write carries a counter one higher than the last, even after counters are cleared (§9.11, R11)", async () => {
  const github = new FakeGitHub();
  const storage = memoryStorage();
  const a = device(github, { storage });
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const name = `${a.sync.settings.deviceId}.bin`;
  const counterOf = () => counterIn(github, a, name);
  assert.equal(await counterOf(), 1, "the first write is 1");
  a.set("two");
  await a.sync.sync();
  assert.equal(await counterOf(), 2);

  // Local counters lost (cleared storage, a reinstall that kept the id): a new instance reads its own
  // file's counter before writing, so it never goes backwards.
  storage.removeItem(`${APP}:highest-counters`);
  const again = device(github, { storage, doc: a.doc });
  await again.sync.start();
  again.set("three");
  await again.sync.sync();
  assert.equal(await counterOf(), 3);
});

test("a lower counter is reported as a rollback without lowering the remembered one; an equal one is not (§9.11, R12)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  a.set("one");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  const aName = `${a.sync.settings.deviceId}.bin`;
  const old = { ...github.files.get(aName) };
  a.set("two");
  await a.sync.sync();
  await b.sync.sync();
  assert.equal(highestRemembered(b, a), 2);

  // Someone with write access puts A's older file back.
  github.files.set(aName, { ...old, sha: "replayed" });
  github.version++;
  await b.sync.sync();
  assert.deepEqual([b.sync.status().state, b.sync.status().code], ["rollback", "rollback"]);
  assert.equal(highestRemembered(b, a), 2, "not lowered");
  assert.deepEqual(b.keys(), ["one", "two"], "nothing was lost by merging the old state");

  // A sees its own file rolled back and repairs it by publishing with a higher counter.
  await a.sync.sync();
  assert.equal(await counterIn(github, a, aName), 3);
  await b.sync.sync();
  assert.equal(b.sync.status().state, "ok", "healthy again once a higher counter appears");

  // Equal is not a rollback: the same state and counter sealed again (a new IV, so new bytes and a new
  // sha, as when a write is retried) reads fine.
  const { secret, project } = a.sync.settings;
  const deviceId = aName.slice(0, 16);
  const current = await format.open({ secret, appId: APP, project, deviceId, file: new Uint8Array(github.files.get(aName).bytes) });
  const iv = crypto.getRandomValues(new Uint8Array(format.IV_BYTES));
  const resealed = await format.seal({ secret, appId: APP, project, deviceId, counter: current.counter, plaintext: current.plaintext, iv });
  github.files.set(aName, { bytes: resealed });
  github.version++;
  const downloadsBefore = github.calls.filter((c) => c.download).length;
  await b.sync.sync();
  assert.equal(github.calls.filter((c) => c.download).length, downloadsBefore + 1, "the new version was read");
  assert.equal(b.sync.status().state, "ok");
});

test("rollback counters survive moving to another project and back, and the older one-dataset entry is read (R12)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  a.set("one");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  const aName = `${a.sync.settings.deviceId}.bin`;
  const old = { ...github.files.get(aName) };
  a.set("two");
  await a.sync.sync();
  await b.sync.sync();
  assert.equal(highestRemembered(b, a), 2);

  // B syncs another project for a while (a new key, so its own counters there), then comes back.
  await b.sync.connect({ repo: REPO, token: TOKEN, project: "elsewhere" });
  b.set("elsewhere");
  await b.sync.sync();

  // Meanwhile A's older file is put back. Coming back, B must still know A had reached 2.
  github.files.set(aName, { ...old });
  github.version++;
  await join(a, b, TOKEN, { replaceConnection: true });
  assert.equal(b.sync.status().code, "rollback", "the first project's counters were kept");
  assert.equal(highestRemembered(b, a), 2);

  // An app that stored counters before 2026-12-16 kept one dataset as { dataset, highest }; it is read.
  const c = device(github);
  c.storage.setItem(
    `${APP}:highest-counters`,
    JSON.stringify({ dataset: JSON.stringify([REPO, APP]), highest: { [aName.slice(0, 16)]: 2 } }),
  );
  await join(a, c);
  assert.equal(c.sync.status().code, "rollback", "the older entry's counter for A was used");
});

test("a device that joined with a mistyped secret writes nothing, and writes once the link is right (§9.12, R13)", async () => {
  // Found by the Squirrel Tracks swap (2026-12-16): such a device published at once, leaving a file no
  // other device could read, which stayed until deleted by hand.
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  const goodLink = a.sync.syncLink("https://example.org/");
  const secret = a.sync.settings.secret;
  const mistyped = goodLink.replace(`secret=${secret}`, `secret=${secret[0] === "A" ? "B" : "A"}${secret.slice(1)}`);

  const c = device(github);
  c.set("typed on c");
  assert.equal(c.sync.joinFromLink(mistyped), true);
  await c.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(github.files.size, 2, "c wrote no file under its doubtful key");
  assert.equal(c.sync.status().code, "this-device-key");
  await c.sync.sync();
  assert.equal(github.files.size, 2, "nor on a later round");

  // With the right link, its key reads the others' files, and it publishes on that round.
  assert.throws(() => c.sync.joinFromLink(goodLink), { code: "link-replaces-connection" });
  assert.equal(c.sync.joinFromLink(goodLink, { replaceConnection: true }), true);
  await c.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(github.files.size, 3);
  assert.equal(c.sync.status().state, "ok");
  await a.sync.sync();
  assert.ok(a.keys().includes("typed on c"), "nothing typed before the fix was lost");
  assert.equal(a.sync.status().state, "ok");
});

test("the browser hooks are injected: start() never touches window or document", async () => {
  const github = new FakeGitHub();
  let wakeCallback = null;
  let unsubscribed = false;
  const sync = new RepoSync({
    appId: APP,
    Y,
    doc: new Y.Doc(),
    storage: memoryStorage(),
    fetch: github.fetch,
    isHidden: () => false,
    subscribeToWake: (callback) => {
      wakeCallback = callback;
      return () => (unsubscribed = true);
    },
  });
  await sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(typeof wakeCallback, "function");
  const lists = github.count("GET", /devices$/);
  await wakeCallback();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(github.count("GET", /devices$/), lists + 1, "waking pulls");
  sync.stop();
  assert.equal(unsubscribed, true);
});

// ── Gaps found when mapping the tests to SPEC.md (step 4) ─────────────────

test("a new secret is 16 random bytes as 22 base64url characters, different on every device (R2)", async () => {
  const github = new FakeGitHub();
  const asked = [];
  const randomBytes = (count) => {
    asked.push(count);
    return globalThis.crypto.getRandomValues(new Uint8Array(count));
  };
  const sync = new RepoSync({ appId: APP, Y, doc: new Y.Doc(), storage: memoryStorage(), fetch: github.fetch, randomBytes, backgroundSync: false });
  await sync.connect({ repo: REPO, token: TOKEN });
  const { secret } = sync.settings;
  assert.match(secret, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(Buffer.from(secret, "base64url").length, 16, "128 bits");
  assert.ok(asked.includes(16), "drawn from the random source, not chosen");
  const other = device(new FakeGitHub());
  await other.sync.connect({ repo: REPO, token: TOKEN });
  assert.notEqual(other.sync.settings.secret, secret);
});

test("a secret is only ever created by connect(), never by joining, starting or syncing (§9.8, R6)", async () => {
  const github = new FakeGitHub();
  const idle = device(github);
  assert.equal(idle.sync.start(), null, "nothing to start without settings");
  await idle.sync.sync();
  assert.equal(idle.sync.settings, null);
  assert.equal(github.calls.length, 0, "and nothing was sent");

  const joined = device(github);
  joined.sync.joinFromLink(linkFor(SECRET_X));
  await joined.sync.sync(); // no token yet: not configured, so nothing happens
  assert.equal(joined.sync.settings.secret, SECRET_X, "the link's secret, not a new one");
  assert.equal(joined.sync.settings.newSecretUnwritten, false, "R7's re-list is for created secrets only");

  const restored = device(github);
  restored.sync.joinFromRecord(buildRecoveryRecord({ repo: REPO, project: APP, secret: SECRET_Y }, { appId: APP }));
  assert.equal(restored.sync.settings.secret, SECRET_Y);
  assert.equal(github.files.size, 0, "no device wrote anything");
});

test("across a busy history a device writes only its own file and never deletes (§9.7, R1)", async () => {
  const github = new FakeGitHub();
  const writes = new Map(); // device -> [{ method, path }]
  const recording = (name) => ({
    fetch: (url, init = {}) => {
      if (init.method && init.method !== "GET") writes.get(name).push({ method: init.method, path: new URL(url).pathname });
      return github.fetch(url, init);
    },
  });
  const make = (name, options) => {
    writes.set(name, []);
    return device(recording(name), options);
  };
  const a = make("a");
  const b = make("b");
  const stranger = make("stranger");
  const tab = make("a-tab", { storage: a.storage });
  a.set("one");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  await seedOwnFile(github, stranger, SECRET_X);
  stranger.sync.joinFromLink(linkFor(SECRET_X));
  await stranger.sync.connect({ repo: REPO, token: TOKEN }); // a file under another key
  await tab.sync.start();
  for (const [d, key] of [[a, "two"], [b, "three"], [tab, "four"], [stranger, "five"]]) {
    d.set(key);
    await d.sync.sync();
  }
  // b's file damaged and A's rolled back: neither tempts another device to "repair" it.
  const bName = `${b.sync.settings.deviceId}.bin`;
  const damaged = Buffer.from(github.files.get(bName).bytes);
  damaged[damaged.length - 1] ^= 1;
  github.files.set(bName, { sha: "damaged", bytes: damaged });
  github.version++;
  for (const d of [a, tab, stranger, b]) await d.sync.sync();
  await b.sync.replaceOwnFile(); // b's explicit choice, for its own file
  for (const d of [a, b, stranger]) await d.sync.sync();

  for (const [name, d] of [["a", a], ["a-tab", tab], ["b", b], ["stranger", stranger]]) {
    const own = `/repos/${REPO}/contents/${APP}/devices/${d.sync.settings.deviceId}.bin`;
    assert.ok(writes.get(name).length > 0, `${name} wrote something`);
    for (const write of writes.get(name)) {
      assert.equal(write.method, "PUT", `${name} never deletes`);
      assert.equal(write.path, own, `${name} writes only its own file`);
    }
  }
});

test("our own damaged or malformed file is held, not overwritten, until the user chooses to replace it (§9.5, R3)", async () => {
  for (const [code, spoil] of [
    ["own-file-damaged", (bytes) => {
      const out = Buffer.from(bytes);
      out[out.length - 1] ^= 1;
      return out;
    }],
    ["own-file-malformed", () => Buffer.from([1, ...new Array(40).fill(0)])],
  ]) {
    const github = new FakeGitHub();
    const a = device(github);
    a.set("mine");
    await a.sync.connect({ repo: REPO, token: TOKEN });
    const name = `${a.sync.settings.deviceId}.bin`;
    github.files.set(name, { sha: "spoiled", bytes: spoil(github.files.get(name).bytes) });
    github.version++;
    a.sync.stop();
    const reloaded = device(github, { storage: a.storage, doc: a.doc }); // a reload reads its own file again
    await reloaded.sync.start();
    reloaded.set("more");
    await reloaded.sync.sync();
    const status = reloaded.sync.status();
    assert.deepEqual([status.state, status.code, status.canReplace], ["own-file-unreadable", code, true], code);
    assert.equal(github.files.get(name).sha, "spoiled", `${code}: not overwritten`);
    await reloaded.sync.replaceOwnFile();
    assert.notEqual(github.files.get(name).sha, "spoiled", `${code}: replaced on request`);
    assert.equal(reloaded.sync.status().state, "ok");
  }
});

test("each write uses a fresh IV from the platform generator unless a test supplies one (§9.13, R14)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const name = `${a.sync.settings.deviceId}.bin`;
  const ivOf = () => Buffer.from(github.files.get(name).bytes).subarray(5, 17).toString("hex");
  const seen = new Set([ivOf()]);
  for (const value of ["two", "three", "four"]) {
    a.set(value);
    await a.sync.sync();
    seen.add(ivOf());
  }
  assert.equal(seen.size, 4, "four writes, four different IVs");
  // Sealing the same state twice with no IV given is refused: the IV is never defaulted to a fixed value.
  const ctx = { secret: SECRET_X, appId: APP, project: APP, deviceId: "0123456789abcdef", counter: 1, plaintext: new Uint8Array(0) };
  await assert.rejects(format.seal(ctx));
});

// A rate limit (SPEC.md §6, Errors): recognised in both of GitHub's shapes, waited out for as long as the host said,
// and not asked again meanwhile, since GitHub warns that carrying on while limited can get an integration banned.
test("a rate limit is recognised in each shape GitHub uses, and a plain 403 is still a missing permission", async () => {
  const shapes = [
    ["primary: 403 with Remaining 0", { status: 403, headers: { "X-RateLimit-Remaining": "0" } }, "rate-limited"],
    ["secondary: 403 with Retry-After", { status: 403, headers: { "Retry-After": "30" } }, "rate-limited"],
    ["429 alone", { status: 429, headers: {} }, "rate-limited"],
    ["403 with neither", { status: 403, headers: {} }, "forbidden"],
  ];
  for (const [name, shape, code] of shapes) {
    const github = new FakeGitHub();
    const a = device(github);
    await a.sync.connect({ repo: REPO, token: TOKEN });
    github.rateLimited = shape;
    await a.sync.sync();
    assert.equal(a.sync.status().code, code, name);
  }
});

test("a rate-limited device waits as long as the host said, sends nothing meanwhile, then carries on", async () => {
  const github = new FakeGitHub();
  let clock = Date.now();
  const a = device(github, { now: () => new Date(clock) });
  a.set("one");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  // Retry-After: 120 seconds.
  github.rateLimited = { status: 429, headers: { "Retry-After": "120" } };
  await a.sync.sync();
  const limited = a.sync.status();
  assert.equal(limited.code, "rate-limited");
  assert.equal(limited.retryAt.getTime(), clock + 120_000, "the status says when it will try again");

  github.rateLimited = false;
  a.set("two");
  github.calls.length = 0;
  clock += 119_000;
  await a.sync.sync();
  assert.equal(github.calls.length, 0, "no request at all before the wait is over");
  assert.equal(a.sync.status().code, "rate-limited");

  clock += 1_000;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "ok");
  assert.equal(a.sync.status().retryAt, undefined);
  assert.ok(github.calls.length > 0);
});

test("a rate limit with no time given waits 1 minute, doubling each time in a row, to at most 15 minutes", async () => {
  const github = new FakeGitHub();
  let clock = Date.now();
  const a = device(github, { now: () => new Date(clock) });
  await a.sync.connect({ repo: REPO, token: TOKEN });
  github.rateLimited = true; // 403, Remaining 0, and no reset time

  const waits = [];
  for (let i = 0; i < 7; i++) {
    const before = clock;
    await a.sync.sync();
    waits.push((a.sync.status().retryAt.getTime() - before) / 60_000);
    clock = a.sync.status().retryAt.getTime();
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 15, 15, 15]);

  // A round that works forgets the count.
  github.rateLimited = false;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "ok");
  github.rateLimited = true;
  const before = clock;
  await a.sync.sync();
  assert.equal((a.sync.status().retryAt.getTime() - before) / 60_000, 1);
});

test("the primary limit's reset time is used when no Retry-After is given, and a wait is never over an hour", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const resetIn = (seconds) => String(Math.floor(Date.now() / 1000) + seconds);

  github.rateLimited = { status: 403, headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": resetIn(300) } };
  await a.sync.sync();
  const wait = a.sync.status().retryAt.getTime() - Date.now();
  assert.ok(wait > 290_000 && wait <= 300_000, `waits for the reset, about 300 s (was ${wait} ms)`);

  const github2 = new FakeGitHub();
  const b = device(github2);
  await b.sync.connect({ repo: REPO, token: TOKEN });
  github2.rateLimited = { status: 429, headers: { "Retry-After": "999999" } };
  await b.sync.sync();
  assert.ok(b.sync.status().retryAt.getTime() - Date.now() <= 3_600_000, "capped at an hour");
});

test("a link does not replace a set-up device's connection unasked (§9.15)", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const before = a.sync.settings;
  for (const link of [
    linkFor(SECRET_X),
    linkFor(before.secret, { project: "elsewhere" }),
    linkFor(before.secret, { repo: "other/repo" }),
  ]) {
    assert.throws(() => a.sync.joinFromLink(link), { code: "link-replaces-connection" }, link);
    assert.deepEqual(a.sync.settings, before, link);
  }
  assert.equal(a.sync.joinFromLink(a.sync.syncLink("https://example.org/")), true, "its own link");
  assert.equal(a.sync.joinFromLink(linkFor(SECRET_X), { replaceConnection: true }), true);
  assert.equal(a.sync.settings.secret, SECRET_X);
});

test("a change not yet published is still marked after a restart", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  github.offline = true;
  a.set("typed offline");
  await a.sync.sync();
  assert.equal(a.sync.hasUnpublishedChanges, true);
  a.sync.stop();

  github.offline = false;
  const again = new RepoSync({ appId: APP, Y, doc: a.doc, storage: a.storage, fetch: github.fetch, backgroundSync: false });
  assert.equal(again.hasUnpublishedChanges, true);
  await again.start();
  assert.equal(again.hasUnpublishedChanges, false);
  assert.ok(again.lastPush, "it wrote");
  again.stop();
});
