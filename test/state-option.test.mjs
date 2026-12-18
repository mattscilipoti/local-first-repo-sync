// RepoSync's `state` option: an app that does not use Yjs gives three functions instead of `Y` and `doc`. The app
// here is a table of records with a logical clock and tombstones, the shape picr-web's data has, with encode and
// merge that take a moment (IndexedDB does), so nothing in RepoSync may assume they finish at once.
//
// What the format and RepoSync must do for any state, not only Yjs: converge, publish local edits, never publish
// a merge (R8), retry a file whose merge failed, and stop listening when stopped.
import test from "node:test";
import assert from "node:assert/strict";
import { RepoSync } from "../src/repo-sync.js";
import { StateFromNewerAppError, isStateFromNewerApp } from "../src/errors.js";
import { yjsState } from "../src/yjs-state.js";
import * as Y from "yjs";
import { FakeGitHub, TOKEN, REPO } from "../src/testing/fake-github.js";
import { memoryStorage } from "./helpers.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const later = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One device's data: records keyed by id, the later `updatedAt` wins, a delete is a record with `deleted: true`
 * (a tombstone). `state` is what RepoSync is given; its encode and merge take a moment, as IndexedDB's do.
 */
function device(github) {
  const records = new Map();
  const listeners = new Set();
  let clock = 0;
  const announce = () => listeners.forEach((listener) => listener());
  const data = {
    records,
    listeners,
    failMerges: 0, // the next merges throw, as an app does for a schema it does not know
    maxSchema: 1, // the newest record schema this version of the app can read
    /** An edit by the app: it is announced. */
    edit(id, value) {
      records.set(id, { id, value, updatedAt: ++clock, deleted: false });
      announce();
    },
    remove(id) {
      records.set(id, { ...records.get(id), updatedAt: ++clock, deleted: true });
      announce();
    },
    live: () => [...records.values()].filter((r) => !r.deleted).map((r) => r.id).sort(),
    state: {
      encode: async () => {
        await later();
        return encoder.encode(JSON.stringify([...records.values()]));
      },
      merge: async (bytes) => {
        await later();
        const incoming = JSON.parse(decoder.decode(bytes));
      // A state with a record from a newer schema is declined as a whole, before anything is written.
      if (incoming.some((record) => (record.schema ?? 1) > data.maxSchema)) throw new StateFromNewerAppError();
      if (data.failMerges > 0) {
          data.failMerges--;
          throw new Error("schema not known");
        }
        for (const record of incoming) {
          const mine = records.get(record.id);
          if (!mine || record.updatedAt > mine.updatedAt) records.set(record.id, record); // not announced: not an edit
          clock = Math.max(clock, record.updatedAt);
        }
      },
      subscribe: (onLocalChange) => {
        listeners.add(onLocalChange);
        return () => listeners.delete(onLocalChange);
      },
    },
  };
  const sync = new RepoSync({ appId: "test-app", state: data.state, storage: memoryStorage(), fetch: github.fetch, backgroundSync: false });
  return { data, sync };
}

async function join(host, guest) {
  const link = host.sync.syncLink("https://example.org/");
  assert.equal(guest.sync.joinFromLink(link.slice(link.indexOf("#"))), true);
  await guest.sync.connect({ repo: REPO, token: TOKEN });
}

const puts = (github) => github.calls.filter((call) => call.method === "PUT").length;

test("two devices with a state that is not Yjs converge, and a delete (a tombstone) survives", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.data.edit("r1", "one");
  a.data.edit("r2", "two");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.status().state, "ok", a.sync.status().message);

  const b = device(github);
  await join(a, b);
  assert.deepEqual(b.data.live(), ["r1", "r2"], "b merged a's state on its first round");

  // b deletes r1 and a edits r2: both changes must reach both devices, and the delete must not come back.
  b.sync.start();
  await later(20);
  b.data.remove("r1");
  b.data.edit("r3", "three");
  await b.sync.sync();
  await a.sync.sync();
  assert.deepEqual(a.data.live(), ["r2", "r3"], "the tombstone reached a");
  await b.sync.sync();
  assert.deepEqual(b.data.live(), ["r2", "r3"]);
  b.sync.stop();
});

test("a merge is not published back (R8), and an app's own change is", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.data.edit("r1", "one");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const b = device(github);
  await join(a, b);
  b.sync.start();
  await later(20);
  const before = puts(github);
  await a.sync.sync();
  await b.sync.sync();
  assert.equal(puts(github), before, "b merged a's file and wrote nothing");
  assert.equal(b.sync.hasUnpublishedChanges, false);

  b.data.edit("r2", "two"); // the app's own change: announced through subscribe
  assert.equal(b.sync.hasUnpublishedChanges, true);
  await b.sync.sync();
  assert.equal(puts(github), before + 1);
  assert.equal(b.sync.hasUnpublishedChanges, false);
  b.sync.stop();
});

test("a file whose merge failed is tried again on the next round, not skipped", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.data.edit("r1", "one");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  const b = device(github);
  b.data.failMerges = 1;
  await join(a, b); // the first round fails in merge
  assert.equal(b.sync.status().state, "error");
  assert.deepEqual(b.data.live(), []);
  await b.sync.sync(); // the listing has not changed, but the file was never merged
  assert.equal(b.sync.status().state, "ok", b.sync.status().message);
  assert.deepEqual(b.data.live(), ["r1"]);
});

test("stop() stops listening, and the listener is the one subscribe returned", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  a.sync.start();
  assert.equal(a.data.listeners.size, 1);
  a.sync.stop();
  assert.equal(a.data.listeners.size, 0);
  a.data.edit("r1", "x");
  assert.equal(a.sync.hasUnpublishedChanges, false, "a stopped device does not hear edits");
});

test("a state whose encode does not give bytes is reported, and nothing is written", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.data.state.encode = async () => "not bytes";
  await a.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(a.sync.status().state, "error");
  assert.equal(a.sync.status().code, "unexpected");
  assert.equal(puts(github), 0);
});

test("RepoSync takes either `state` or `Y` and `doc`, and checks what it was given", () => {
  const storage = memoryStorage();
  const state = { encode() {}, merge() {}, subscribe() {} };
  const doc = new Y.Doc();
  assert.throws(() => new RepoSync({ appId: "test-app", storage }), /needs `state`, or `Y` and `doc`/);
  assert.throws(() => new RepoSync({ appId: "test-app", storage, Y }), /needs `state`, or `Y` and `doc`/);
  assert.throws(() => new RepoSync({ appId: "test-app", storage, state, Y, doc }), /either `state`, or `Y` and `doc`/);
  assert.throws(() => new RepoSync({ appId: "test-app", storage, state: { encode() {}, merge() {} } }), /state\.subscribe must be a function/);
  new RepoSync({ appId: "test-app", storage, state }); // fine
  new RepoSync({ appId: "test-app", storage, Y, doc }); // fine: the Yjs shorthand
});

test("yjsState is what `Y` and `doc` become: an app's own edit is announced, a merge from the repository is not", () => {
  const doc = new Y.Doc();
  const state = yjsState({ Y, doc, repositoryOrigin: "from-repo" });
  let announced = 0;
  const unsubscribe = state.subscribe(() => announced++);
  doc.getMap("items").set("local", true);
  assert.equal(announced, 1);
  const other = new Y.Doc();
  other.getMap("items").set("remote", true);
  state.merge(Y.encodeStateAsUpdate(other));
  assert.equal(announced, 1, "a merge is not an edit");
  assert.deepEqual([...doc.getMap("items").keys()].sort(), ["local", "remote"]);
  unsubscribe();
  doc.getMap("items").set("later", true);
  assert.equal(announced, 1);
  assert.ok(state.encode() instanceof Uint8Array);
});

test("a state declined as from a newer version of the app is skipped and reported, and holds back neither the other files nor this device's writes (§9.14, R3)", async () => {
  const github = new FakeGitHub();
  const a = device(github); // this version of the app reads schema 1
  a.data.edit("r1", "one");
  await a.sync.connect({ repo: REPO, token: TOKEN });

  // b runs a newer version of the app, which has saved a record of schema 2.
  const b = device(github);
  b.data.maxSchema = 2;
  await join(a, b);
  b.sync.start();
  await later(20);
  b.data.records.set("n", { id: "n", value: "new", updatedAt: 50, deleted: false, schema: 2 });
  b.data.edit("r2", "two");
  await b.sync.sync();

  // c is another ordinary device, so there is a readable file next to the one that is declined.
  const c = device(github);
  await join(a, c);
  c.data.edit("r3", "three");
  c.sync.start();
  await later(20);
  await c.sync.sync();
  assert.deepEqual(c.data.live(), ["r1", "r3"], "c merged a's file and skipped b's");

  const before = puts(github);
  a.sync.start();
  await later(20);
  a.data.edit("r4", "four"); // a's own change, made while b's file cannot be read
  await a.sync.sync();
  assert.deepEqual(a.data.live(), ["r1", "r3", "r4"], "a merged c's file, and skipped b's without stopping");
  assert.equal(a.sync.status().state, "needs-app-update");
  assert.equal(a.sync.status().code, "newer-file");
  assert.equal(puts(github), before + 1, "a still published its own change");

  // Nothing is lost for a, and nothing is downloaded again while b's file is unchanged.
  const downloads = () => github.calls.filter((call) => call.download).length;
  const known = downloads();
  await a.sync.sync();
  assert.equal(downloads(), known, "the skipped file is remembered by its sha");
  for (const d of [a, b, c]) d.sync.stop();
});

test("StateFromNewerAppError is recognised by its code too, and nothing else is", () => {
  assert.equal(isStateFromNewerApp(new StateFromNewerAppError()), true);
  assert.equal(isStateFromNewerApp({ code: "state-from-newer-app" }), true, "a copy of the package vendored twice");
  assert.equal(isStateFromNewerApp(new Error("schema not known")), false);
  assert.equal(isStateFromNewerApp(null), false);
});
