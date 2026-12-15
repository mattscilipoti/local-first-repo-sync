const assert = require("node:assert/strict");
const { test } = require("node:test");
const Y = require("yjs");
const GitHubSync = require("./github-sync.js");
const DataStore = require("./store.js");
const Recovery = require("./recovery.js");
const { FakeGitHub, TOKEN, REPO } = require("../../scripts/fake-github.cjs");

globalThis.GitHubSync = GitHubSync; // recovery.js validates repos with it, as in the browser

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

let ids = 0;
function device(github) {
  const doc = new Y.Doc();
  const store = new DataStore(Y, doc, { idFactory: () => `r${++ids}` });
  const storage = memoryStorage();
  const sync = new GitHubSync({
    Y,
    doc,
    storage,
    fetch: github.fetch,
    autoSchedule: false,
  });
  return { doc, store, sync, storage };
}

test("a record round-trips through JSON and describes the format", () => {
  const record = Recovery.build(
    { repo: REPO, secret: "s".repeat(22) },
    { appUrl: "https://example.org/", now: new Date("2026-11-25T10:00:00Z") },
  );
  assert.equal(record.createdAt, "2026-11-25T10:00:00.000Z");
  assert.deepEqual(Recovery.parse(Recovery.toJSON(record)), record);
  assert.match(Recovery.toText(record), /Secret:\s+s{22}/);
  assert.equal(record.format.iterations, 200000);
});

test("bad, missing or newer records are refused in plain language", () => {
  const good = Recovery.build({ repo: REPO, secret: "s".repeat(22) });
  assert.throws(() => Recovery.parse("{nope"), /not a recovery record/);
  assert.throws(() => Recovery.parse({}), /not a recovery record/);
  assert.throws(
    () => Recovery.parse({ ...good, schema: "local-first-recovery/2" }),
    /newer/,
  );
  assert.throws(() => Recovery.parse({ ...good, repo: "nonsense" }), /repository/);
  assert.throws(() => Recovery.parse({ ...good, secret: "short" }), /secret/);
  assert.throws(() => Recovery.parse({ ...good, folder: "other" }), /folder/);
  assert.throws(() => Recovery.parse({ ...good, format: { version: 2 } }), /format/);
});

test("the challenge checks a few characters without showing the secret", () => {
  const secret = "abcdefghijklmnopqrstuv";
  let n = 0;
  const positions = Recovery.challenge(secret, () => (n += 5) % secret.length);
  assert.equal(positions.length, 4);
  assert.deepEqual(
    positions,
    [...positions].sort((a, b) => a - b),
  );
  const right = positions.map((p) => secret[p - 1]).join("");
  assert.equal(Recovery.checkAnswer(secret, positions, right), true);
  assert.equal(
    Recovery.checkAnswer(secret, positions, right.split("").reverse().join("")),
    false,
  );
  assert.equal(Recovery.checkAnswer(secret, positions, ""), false);
});

test("reminders: due until verified, quiet when snoozed, due again after 90 days", () => {
  const storage = memoryStorage();
  const day = new Date("2026-11-25T10:00:00Z");
  assert.equal(Recovery.due(storage, day), true);
  Recovery.snooze(storage, day);
  assert.equal(Recovery.due(storage, new Date(day.getTime() + 3 * 86400000)), false);
  assert.equal(Recovery.due(storage, new Date(day.getTime() + 8 * 86400000)), true);
  Recovery.markVerified(storage, day);
  assert.equal(Recovery.due(storage, new Date(day.getTime() + 30 * 86400000)), false);
  assert.equal(Recovery.due(storage, new Date(day.getTime() + 91 * 86400000)), true);
  assert.doesNotMatch(storage.getItem(Recovery.STATUS_KEY), /secret/);
});

test("a fresh browser restores everything from the record and a new token", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  const id = a.store.createTask("Hoard acorns");
  a.store.setCell("2026-11-22", id, 7, true);
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const record = Recovery.build(a.sync.settings);

  const fresh = device(github); // everything else is lost
  await assert.rejects(
    fresh.sync.connect({ repo: REPO, token: TOKEN }),
    /already holds data/,
    "without the record the repository cannot be joined",
  );
  fresh.sync.joinFromRecord(Recovery.parse(Recovery.toJSON(record)));
  assert.equal(fresh.sync.needsToken(), true);
  await fresh.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(fresh.sync.status().state, "ok");
  assert.deepEqual(fresh.store.readDay("2026-11-22").tasks, ["Hoard acorns"]);
});

test("a lost token with the secret intact keeps the key for the same repository", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.store.createTask("Keep");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const secret = a.sync.settings.secret;
  await a.sync.connect({ repo: REPO, token: TOKEN }); // token renewed
  assert.equal(a.sync.settings.secret, secret);
});

test("a record for an unsupported version is refused by joinFromRecord", () => {
  const a = device(new FakeGitHub());
  assert.throws(
    () => a.sync.joinFromRecord({ schema: "local-first-recovery/2" }),
    /can't be used/,
  );
  assert.equal(a.sync.settings, null);
});

test("the text from Copy as text can be pasted back to restore", () => {
  const record = Recovery.build(
    { repo: REPO, secret: "kpU7NPAJrkV3XLKc8iAZbA" },
    { appUrl: "http://localhost:5000/", now: new Date("2026-11-25T21:10:19.675Z") },
  );
  assert.deepEqual(Recovery.parse(Recovery.toText(record)), record);
  // Only the key-value lines, as a user might select them.
  const lines = Recovery.toText(record).split("\n").slice(3, 9).join("\n");
  assert.equal(Recovery.parse(lines).secret, "kpU7NPAJrkV3XLKc8iAZbA");
});

test("a damaged status does not switch the reminder off", () => {
  const map = new Map([
    [Recovery.STATUS_KEY, '{"verifiedAt":"garbage","snoozedUntil":"x"}'],
  ]);
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: () => {} };
  assert.equal(Recovery.due(storage, new Date("2026-12-12")), true);
});
