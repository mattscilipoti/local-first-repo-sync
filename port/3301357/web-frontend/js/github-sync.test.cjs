const assert = require("node:assert/strict");
const { test } = require("node:test");
const Y = require("yjs");
const GitHubSync = require("./github-sync.js");
const DataStore = require("./store.js");
const Recovery = require("./recovery.js");

const { FakeGitHub, TOKEN, REPO } = require("../../scripts/fake-github.cjs");

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

let ids = 0;
function device(github, { storage = memoryStorage() } = {}) {
  const doc = new Y.Doc();
  const store = new DataStore(Y, doc, { idFactory: () => `t${++ids}` });
  const sync = new GitHubSync({
    Y,
    doc,
    storage,
    fetch: github.fetch,
    autoSchedule: false,
  });
  return { doc, store, sync, storage };
}

const join = async (host, guest) => {
  const link = host.sync.link("https://example.org/");
  assert.equal(guest.sync.joinFromHash(link.slice(link.indexOf("#"))), true);
  await guest.sync.connect({ repo: REPO, token: TOKEN });
};

const bubbles = (store, date = "2026-11-22") =>
  store.readDay(date).gridData.map((row) => row.flatMap((f, slot) => (f ? [slot] : [])));

test("connecting checks the repository and token and reports a public repo", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  assert.deepEqual(await a.sync.connect({ repo: REPO, token: TOKEN }), { private: true });
  assert.equal(a.sync.isConfigured(), true);
  assert.equal(a.sync.status().state, "ok");

  const publicRepo = device(new FakeGitHub({ isPrivate: false }));
  assert.deepEqual(await publicRepo.sync.connect({ repo: REPO, token: TOKEN }), {
    private: false,
  });
});

test("connecting rejects bad input, bad tokens, unknown repos and read-only tokens", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await assert.rejects(a.sync.connect({ repo: "nonsense", token: TOKEN }), /owner\/name/);
  await assert.rejects(a.sync.connect({ repo: REPO, token: "short" }), /access token/);
  await assert.rejects(
    a.sync.connect({ repo: REPO, token: "github_pat_" + "b".repeat(30) }),
    /rejected the access token/,
  );
  await assert.rejects(
    a.sync.connect({ repo: "me/other", token: TOKEN }),
    /not found|no access/,
  );
  await assert.rejects(
    device(new FakeGitHub({ push: false })).sync.connect({ repo: REPO, token: TOKEN }),
    /Contents: Read and write/,
  );
  assert.equal(a.sync.isConfigured(), false, "nothing is saved after a failed connect");
});

test("a device's data is published encrypted, not as readable text", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const id = a.store.createTask("Secret project name");
  a.store.setCell("2026-11-22", id, 5, true);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(github.files.size, 1);
  const [{ bytes }] = [...github.files.values()];
  assert.equal(bytes[0], 1);
  assert.equal(bytes.includes(Buffer.from("Secret project name")), false);
  assert.equal(bytes.toString("latin1").includes("2026-11-22"), false);
});

test("devices that are never open together converge through the repository", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  const id = a.store.createTask("Writing");
  a.store.setCell("2026-11-22", id, 5, true);
  a.store.setDayField("2026-11-22", "memo", "from A");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  await join(a, b); // B arrives later and receives A's data
  assert.deepEqual(b.store.readDay("2026-11-22").tasks, ["Writing"]);
  assert.deepEqual(bubbles(b.store), [[5]]);
  assert.equal(b.store.readDay("2026-11-22").memo, "from A");

  b.store.setCell("2026-11-22", id, 6, true); // B edits while A is closed
  await b.sync.sync();
  await a.sync.sync(); // A opens later
  assert.deepEqual(bubbles(a.store), [[5, 6]]);
});

test("edits made on two devices at once are merged", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  const id = a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);

  a.store.setCell("2026-11-22", id, 1, true);
  b.store.setCell("2026-11-22", id, 2, true);
  b.store.setDayField("2026-11-22", "notes", "b's notes");
  await a.sync.sync();
  await b.sync.sync();
  await a.sync.sync();
  for (const d of [a, b]) {
    assert.deepEqual(bubbles(d.store), [[1, 2]]);
    assert.equal(d.store.readDay("2026-11-22").notes, "b's notes");
  }
});

test("a new device with its own data publishes it for the others", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const b = device(github);
  const id = b.store.createTask("Only on B");
  b.store.setCell("2026-11-21", id, 9, true);
  await join(a, b);
  await a.sync.sync();
  assert.deepEqual(a.store.readDay("2026-11-21").tasks, ["Only on B"]);
});

test("an idle round downloads nothing and writes nothing", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const puts = github.count("PUT", /./);
  const downloads = github.calls.filter((c) => c.raw).length;
  github.calls.length = 0;
  await a.sync.sync();
  await a.sync.sync();
  assert.equal(github.count("PUT", /./), 0);
  assert.equal(puts, 1);
  assert.equal(github.calls.filter((c) => c.raw).length, 0);
  assert.equal(downloads, 0, "our own file was never downloaded");
  assert.equal(github.calls[1].etag, '"v1"', "later checks are conditional");
});

test("changes that came from GitHub are not pushed back", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  const id = a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  a.store.setCell("2026-11-22", id, 3, true);
  await a.sync.sync();
  const before = github.count("PUT", /./);
  await b.sync.sync();
  assert.equal(b.sync.dirty, false);
  await b.sync.sync();
  assert.equal(github.count("PUT", /./), before);
});

test("two tabs of one device recover from a stale file version", async () => {
  const github = new FakeGitHub();
  const storage = memoryStorage();
  const tab1 = device(github, { storage });
  const id = tab1.store.createTask("Writing");
  await tab1.sync.connect({ repo: REPO, token: TOKEN });
  const tab2 = device(github, { storage });
  tab2.sync.keyPromise = null;
  await tab2.sync.start();
  tab1.store.setCell("2026-11-22", id, 1, true);
  tab2.store.setCell("2026-11-22", id, 2, true);
  await tab1.sync.sync(); // tab1 writes the shared file
  await tab2.sync.sync(); // tab2's version is stale, so it merges and retries
  await tab1.sync.sync();
  assert.deepEqual(bubbles(tab1.store), [[1, 2]]);
  assert.deepEqual(bubbles(tab2.store), [[1, 2]]);
  assert.equal(tab2.sync.status().state, "ok");
});

test("a device with a different key cannot read the data and says so", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const id = a.store.createTask("Writing");
  a.store.setCell("2026-11-22", id, 1, true);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const stranger = device(github);
  stranger.sync.joinFromHash(
    `#github=${REPO}&secret=${"x".repeat(22)}&project=squirrel-tracks`,
  ); // a different key
  await stranger.sync.connect({ repo: REPO, token: TOKEN });
  assert.deepEqual(stranger.store.readDay("2026-11-22").tasks, []);
  assert.equal(stranger.sync.status().state, "error");
  assert.match(stranger.sync.status().message, /could not be (decrypted|read)/);
});

test("a new device cannot invent its own key for a repository that already has data", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const b = device(github);
  await assert.rejects(
    b.sync.connect({ repo: REPO, token: TOKEN }),
    /already holds data from another device.*sync link/s,
  );
  assert.equal(b.sync.settings, null, "nothing was saved, so no mismatched key exists");
  assert.equal(github.files.size, 1, "and nothing was written to the repository");
});

test("a device that set up with the wrong key recovers by joining with the right link", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  const idA = a.store.createTask("From A");
  a.store.setCell("2026-11-22", idA, 1, true);
  const idB = b.store.createTask("From B");
  b.store.setCell("2026-11-22", idB, 2, true);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  b.sync.joinFromHash(`#github=${REPO}&secret=${"y".repeat(22)}&project=squirrel-tracks`); // B went its own way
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
    assert.deepEqual(d.store.readDay("2026-11-22").tasks.sort(), ["From A", "From B"]);
  }
});

test("joining from a link keeps the token out of the link and asks for one", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const link = a.sync.link("https://example.org/app/");
  assert.match(link, /^https:\/\/example\.org\/app\/#github=/);
  assert.equal(link.includes(TOKEN), false);

  const b = device(github);
  assert.equal(b.sync.joinFromHash(link.slice(link.indexOf("#"))), true);
  assert.equal(b.sync.needsToken(), true);
  assert.equal(b.sync.isConfigured(), false);
  assert.equal(b.sync.status().state, "needs-token");
  assert.equal(b.sync.settings.secret, a.sync.settings.secret);
  for (const hash of ["", "#github=nope", "#github=me/x&secret=short", "#other=1"])
    assert.equal(b.sync.joinFromHash(hash), false, hash);
});

test("disconnecting forgets the repository, key and token but not the data", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  a.sync.disconnect();
  assert.equal(a.sync.settings, null);
  assert.equal(a.sync.status().state, "off");
  assert.equal(a.storage.getItem(GitHubSync.STORAGE_KEY), null);
  assert.deepEqual(
    a.store.liveTasks().map((t) => t.name),
    ["Writing"],
  );
  a.store.createTask("More");
  const puts = github.count("PUT", /./);
  await a.sync.sync();
  assert.equal(github.count("PUT", /./), puts, "stopped syncing");
});

test("problems are reported with a plain explanation and recover on their own", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  github.offline = true;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "offline");

  github.offline = false;
  github.rateLimited = true;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "error");
  assert.match(a.sync.status().message, /rate limit/);

  github.rateLimited = false;
  github.token = "github_pat_" + "z".repeat(30); // revoked on GitHub's side
  await a.sync.sync();
  assert.match(a.sync.status().message, /rejected the access token/);

  github.token = TOKEN;
  await a.sync.sync();
  assert.equal(a.sync.status().state, "ok");
});

test("edits made while offline are published once the connection returns", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const id = a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  github.offline = true;
  a.store.setCell("2026-11-22", id, 4, true);
  await a.sync.sync();
  assert.equal(a.sync.dirty, true);
  github.offline = false;
  await a.sync.sync();
  assert.equal(a.sync.dirty, false);
  const b = device(github);
  await join(a, b);
  assert.deepEqual(bubbles(b.store), [[4]]);
});

test("a tampered file is ignored instead of corrupting the data", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const id = a.store.createTask("Writing");
  a.store.setCell("2026-11-22", id, 1, true);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const [name, file] = [...github.files][0];
  const bytes = Buffer.from(file.bytes);
  bytes[bytes.length - 1] ^= 0xff;
  github.files.set(name, { sha: "tampered", bytes });
  const b = device(github);
  await join(a, b);
  assert.deepEqual(b.store.readDay("2026-11-22").tasks, []);
  assert.equal(b.sync.status().state, "error");
});

test("a device set up before the id had its own key keeps its id across a disconnect", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const id = a.sync.settings.deviceId;

  // Simulate the older storage layout: the id only inside the settings.
  const storage = memoryStorage();
  storage.setItem(GitHubSync.STORAGE_KEY, a.storage.getItem(GitHubSync.STORAGE_KEY));
  const doc = new Y.Doc();
  const sync = new GitHubSync({
    Y,
    doc,
    storage,
    fetch: github.fetch,
    autoSchedule: false,
  });
  assert.equal(storage.getItem(GitHubSync.DEVICE_KEY), id, "migrated on startup");

  const link = a.sync.link("https://example.org/");
  sync.disconnect();
  sync.joinFromHash(link.slice(link.indexOf("#")));
  assert.equal(sync.settings.deviceId, id, "rejoining reuses the same file name");
});

test("moving a device to another repository starts a new key and leaves the old repo alone", async () => {
  const prod = new FakeGitHub({ repo: "me/prod" });
  const dev = new FakeGitHub({ repo: "me/dev" });
  const route = (url, init) =>
    (url.includes("/repos/me/dev") ? dev : prod).fetch(url, init);
  const doc = new Y.Doc();
  const store = new DataStore(Y, doc, { idFactory: () => `t${++ids}` });
  const sync = new GitHubSync({
    Y,
    doc,
    storage: memoryStorage(),
    fetch: route,
    autoSchedule: false,
  });
  store.createTask("Writing");
  await sync.connect({ repo: "me/prod", token: TOKEN });
  const prodSecret = sync.settings.secret;
  const deviceId = sync.settings.deviceId;

  await sync.connect({ repo: "me/dev", token: TOKEN });
  assert.notEqual(
    sync.settings.secret,
    prodSecret,
    "a different repository gets its own key",
  );
  assert.equal(sync.settings.deviceId, deviceId, "the device keeps its identity");
  assert.equal(sync.settings.repo, "me/dev");
  assert.equal(dev.files.size, 1, "local data was published to the new repository");
  assert.equal(prod.files.size, 1, "the old repository is left as it was");
});

test("reconnecting to the same repository keeps its key", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const secret = a.sync.settings.secret;
  await a.sync.connect({ repo: REPO, token: TOKEN }); // e.g. pasting a renewed token
  assert.equal(a.sync.settings.secret, secret);
});

test("a newer-version file is never read as ours or overwritten", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const name = `${a.sync.settings.deviceId}.bin`;
  const file = github.files.get(name);
  file.bytes = Uint8Array.from(file.bytes);
  file.bytes[0] = 2;
  file.sha = "newer-sha";
  github.version++;
  a.store.createTask("More");
  await a.sync.sync();
  assert.equal(a.sync.status().state, "needs-update");
  assert.equal(github.files.get(name).sha, "newer-sha", "left alone");
  await a.sync.replaceOwnFile(); // not allowed for a newer file
  assert.equal(github.files.get(name).sha, "newer-sha");
});

test("last push, pull and local change are tracked separately", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  assert.equal(a.sync.lastPush, null);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.ok(a.sync.lastPull && a.sync.lastPush);
  assert.equal(a.sync.lastLocalChange, null);
  a.store.createTask("Edit");
  assert.ok(a.sync.lastLocalChange);
});

test("the own-file message says whether this device's key or the file is at fault", async () => {
  const github = new FakeGitHub();
  const X = "x".repeat(22);
  const Z = "z".repeat(22);
  const b = device(github);
  const a = device(github);
  b.sync.joinFromHash(`#github=${REPO}&secret=${X}&project=squirrel-tracks`);
  await b.sync.connect({ repo: REPO, token: TOKEN }); // B's file under X
  a.sync.joinFromHash(`#github=${REPO}&secret=${Z}&project=squirrel-tracks`);
  await a.sync.connect({ repo: REPO, token: TOKEN }); // A's file under Z

  // B moves to a third key: it can read nothing, its own file included.
  b.sync.joinFromHash(`#github=${REPO}&secret=${"y".repeat(22)}&project=squirrel-tracks`);
  await b.sync.sync();
  let status = b.sync.status();
  assert.equal(status.state, "own-file-unreadable");
  assert.equal(status.canReplace, false);
  assert.match(status.message, /key does not match/);

  // B takes A's key: A's file reads, only B's own old file is stale.
  b.sync.joinFromHash(`#github=${REPO}&secret=${Z}&project=squirrel-tracks`);
  await b.sync.sync();
  status = b.sync.status();
  assert.equal(status.canReplace, true);
  assert.match(status.message, /this device's key is right/i);

  // A, meanwhile, can read itself but not B's file: it blames the other device.
  await a.sync.sync();
  assert.match(a.sync.status().message, /saved under a different key than this device's/);
});

test("restoring from a recovery record resumes syncing when a token is already saved", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  b.sync.joinFromHash(`#github=${REPO}&secret=${"y".repeat(22)}&project=squirrel-tracks`); // a different secret
  b.sync.save({ ...b.sync.settings, token: TOKEN });
  b.sync.start();
  const record = {
    schema: "local-first-recovery/1",
    folder: "devices",
    format: { version: 1 },
    repo: REPO,
    secret: a.sync.settings.secret,
  };
  b.sync.joinFromRecord(record);
  assert.equal(b.sync.running, true, "sync was restarted after the key changed");
  b.sync.stop();
});

test("a failed confirmed replace does not leave the replace permission behind", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  b.store.createTask("Mine");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  b.sync.joinFromHash(`#github=${REPO}&secret=${"y".repeat(22)}&project=squirrel-tracks`);
  await b.sync.connect({ repo: REPO, token: TOKEN });
  b.sync.disconnect();
  await join(a, b);
  assert.equal(b.sync.status().state, "own-file-unreadable");

  const realFetch = b.sync.fetch;
  b.sync.fetch = (url, options = {}) =>
    options.method === "PUT"
      ? Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({}),
          headers: new Map(),
        })
      : realFetch(url, options);
  await b.sync.replaceOwnFile();
  assert.equal(b.sync.replaceOwn, false);
  b.sync.fetch = realFetch;
});

test("a file already found unusable is reported but not downloaded again", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const b = device(github);
  a.store.createTask("Writing");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  await join(a, b);
  const name = `${a.sync.settings.deviceId}.bin`;
  const file = github.files.get(name);
  file.bytes = Uint8Array.from(file.bytes);
  file.bytes[0] = 2; // written by a newer app version
  file.sha = "newer-sha";
  github.version++;
  const downloads = () =>
    github.calls.filter((c) => c.raw && c.path.endsWith(`/${name}`)).length;

  const before = downloads(); // B fetched the good version while joining
  await b.sync.sync();
  const first = downloads();
  assert.equal(first, before + 1);
  assert.equal(b.sync.newer.has(name), true);
  for (const title of ["One", "Two"]) {
    b.store.createTask(title); // B's own push changes the listing, so the next pull relists
    await b.sync.sync();
  }
  assert.equal(downloads(), first, "not fetched again");
  assert.equal(b.sync.newer.has(name), true, "still reported");

  file.sha = "newer-sha-2"; // a new version of the file is looked at again
  github.version++;
  await b.sync.sync();
  assert.equal(downloads(), first + 1);
});

test("a project folder keeps files apart, travels in the link and the recovery record", async () => {
  const github = new FakeGitHub({ project: "squirrel-tracks" });
  const a = device(github);
  a.store.setCell("2026-11-22", a.store.createTask("Writing"), 1, true);
  await a.sync.connect({ repo: REPO, token: TOKEN, project: "squirrel-tracks" });
  assert.equal(a.sync.dir, "squirrel-tracks/devices");
  assert.equal(github.files.size, 1, "written under the project folder");

  // A device that joins by link lands in the same folder and sees the data.
  const b = device(github);
  await join(a, b);
  assert.equal(b.sync.settings.project, "squirrel-tracks");
  assert.deepEqual(b.store.readDay("2026-11-22").tasks, ["Writing"]);

  // The record names the folder, and restoring from it picks the project back up.
  const record = Recovery.build(a.sync.settings);
  assert.equal(record.folder, "squirrel-tracks/devices");
  const c = device(github);
  c.sync.joinFromRecord(Recovery.parse(Recovery.toJSON(record)));
  assert.equal(c.sync.settings.project, "squirrel-tracks");
  assert.equal(Recovery.parse(Recovery.toText(record)).folder, "squirrel-tracks/devices");

  // Another project in the same repository is a different dataset with its own key.
  const other = new FakeGitHub({ project: "other-app" });
  const d = device(other);
  await d.sync.connect({ repo: REPO, token: TOKEN, project: "other-app" });
  assert.equal(d.sync.dir, "other-app/devices");
  assert.notEqual(d.sync.settings.secret, a.sync.settings.secret);
});

test("a device on the repository root keeps devices/, and bad folder names are refused", async () => {
  const github = new FakeGitHub({ project: "" });
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN, project: "" });
  assert.equal(a.sync.dir, "devices");
  assert.equal(a.sync.settings.project, "");
  assert.doesNotMatch(a.sync.link("https://example.org/"), /project/);
  assert.equal(Recovery.build(a.sync.settings).folder, "devices");

  for (const bad of ["../x", "a/../b", "a b", ".", "x/"]) {
    assert.equal(GitHubSync.validProject(bad), false, bad);
  }
  await assert.rejects(
    a.sync.connect({ repo: REPO, token: TOKEN, project: "../x" }),
    /project folder/,
  );
  assert.equal(
    a.sync.joinFromHash(`#github=${REPO}&secret=${"s".repeat(22)}&project=../x`),
    false,
  );
  assert.equal(Recovery.validFolder("squirrel-tracks/devices"), true);
  assert.equal(Recovery.validFolder("../devices"), false);
  assert.equal(Recovery.validFolder("squirrel-tracks"), false);
});

test("a new device uses the app's folder without being asked", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.settings.project, "squirrel-tracks");
  assert.equal(a.sync.dir, "squirrel-tracks/devices");
  assert.equal(a.sync.settings.legacyDir, "");
  assert.match(a.sync.link("https://example.org/"), /project=squirrel-tracks/);
  assert.equal(github.files.size, 1);
});

// A repository whose old files are in devices/ and whose new ones are in squirrel-tracks/devices/.
function twoFolders() {
  const root = new FakeGitHub({ project: "" });
  const project = new FakeGitHub();
  const both = {
    fetch: (url, init) =>
      String(url).includes("/contents/squirrel-tracks/devices")
        ? project.fetch(url, init)
        : root.fetch(url, init),
  };
  return { root, project, both };
}

test("connecting a device that syncs from the root moves it into the app's folder, reading the old folder until it is deleted", async () => {
  const { root, project, both } = twoFolders();
  const day = "2026-11-22";

  // Two devices in the old layout; B has published something A has not merged yet.
  const a = device(both);
  const b = device(both);
  a.store.setCell(day, a.store.createTask("From A"), 1, true);
  await a.sync.connect({ repo: REPO, token: TOKEN, project: "" });
  b.sync.joinFromHash(
    a.sync.link("https://example.org/").split("#")[1].replace(/^/, "#"),
  );
  await b.sync.connect({ repo: REPO, token: TOKEN, project: "" });
  b.store.setCell(day, b.store.createTask("From B"), 2, true);
  await b.sync.sync();
  const oldShas = [...root.files.values()].map((f) => f.sha).sort();
  const secret = a.sync.settings.secret;

  // A connects again, as after "Change access token": it moves without being asked.
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.settings.project, "squirrel-tracks");
  assert.equal(a.sync.settings.secret, secret, "the key is kept");
  assert.equal(a.sync.settings.legacyDir, "devices");
  assert.equal(a.sync.status().state, "ok");
  assert.deepEqual(a.store.readDay(day).tasks.sort(), ["From A", "From B"]);
  assert.equal(project.files.size, 1, "published under the app's folder");
  assert.deepEqual(
    [...root.files.values()].map((f) => f.sha).sort(),
    oldShas,
    "the old folder is untouched",
  );

  // A new device joining by link gets everything from the new folder alone.
  const c = device(both);
  await join(a, c);
  assert.equal(c.sync.settings.legacyDir, "");
  assert.deepEqual(c.store.readDay(day).tasks.sort(), ["From A", "From B"]);

  // B has not moved yet and keeps writing to the old folder; A still picks that up.
  b.store.setCell(day, b.store.createTask("Later from B"), 3, true);
  await b.sync.sync();
  await a.sync.sync();
  assert.ok(a.store.readDay(day).tasks.includes("Later from B"));
  await c.sync.sync();
  assert.ok(c.store.readDay(day).tasks.includes("Later from B"), "republished by A");

  // Once the old folder is deleted the migration is over and A stops looking.
  root.files.clear();
  root.version++;
  const calls = root.calls.length;
  await a.sync.sync();
  assert.equal(a.sync.settings.legacyDir, "");
  await a.sync.sync();
  assert.equal(root.calls.length, calls + 1, "one last look, then none");
});

test("a new device is told to use a link when only the old folder holds data", async () => {
  const { root, both } = twoFolders();
  const a = device(both);
  await a.sync.connect({ repo: REPO, token: TOKEN, project: "" });
  assert.equal(root.files.size, 1);
  const fresh = device(both);
  await assert.rejects(
    fresh.sync.connect({ repo: REPO, token: TOKEN }),
    /already holds data from another device/,
  );
});

test("stage 1 exit: a fresh browser restores everything from the saved record and a replacement token", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const day = "2026-11-22";
  a.store.setCell(day, a.store.createTask("Writing"), 5, true);
  a.store.setCell(day, a.store.createTask("Reading"), 6, true);
  await a.sync.connect({ repo: REPO, token: TOKEN });

  // The user saved the record (as text, the way a password manager holds it) and then
  // lost every browser. The old token is revoked; a new one is made.
  const saved = Recovery.toText(Recovery.build(a.sync.settings));
  github.token = "github_pat_" + "r".repeat(30);

  const fresh = device(github); // a new browser: no settings, no data
  assert.equal(fresh.sync.settings, null);
  fresh.sync.joinFromRecord(Recovery.parse(saved));
  assert.equal(fresh.sync.needsToken(), true, "the record carries no token");
  await fresh.sync.connect({ repo: REPO, token: github.token });
  assert.equal(fresh.sync.status().state, "ok");
  assert.deepEqual(fresh.store.readDay(day).tasks.sort(), ["Reading", "Writing"]);
  assert.deepEqual(bubbles(fresh.store, day).flat().sort(), [5, 6].sort());
  assert.equal(github.files.size, 2, "its own file was added; nothing else changed");
});

test("stage 1 exit: a plaintext backup restores without the sync secret", () => {
  const a = device(new FakeGitHub());
  const day = "2026-11-22";
  a.store.setCell(day, a.store.createTask("Writing"), 5, true);
  const file = Recovery.wrapBackup(a.store.encodeState(), { version: "test" });

  const fresh = device(new FakeGitHub()); // never synced: no secret, no repository
  assert.equal(fresh.sync.settings, null);
  const { meta, state } = Recovery.unwrapBackup(file);
  assert.ok(meta.createdAt);
  fresh.store.applyState(state);
  assert.deepEqual(fresh.store.readDay(day).tasks, ["Writing"]);
});
