// The recovery record (SPEC.md §8), retrieval check, reminder and backups. Ported from Squirrel Tracks'
// recovery.test.cjs (commit 3301357) and changed to the `/2` record.
import test from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub, TOKEN, REPO } from "../src/testing/fake-github.js";
import {
  buildRecoveryRecord,
  parseRecoveryRecord,
  recoveryRecordToJSON,
  recoveryRecordToText,
  pickChallengePositions,
  checkChallengeAnswer,
  RecoveryReminder,
  wrapBackup,
  unwrapBackup,
} from "../src/recovery.js";
import { APP, device, memoryStorage } from "./helpers.js";

const settings = { repo: REPO, project: APP, secret: "s".repeat(22) };

test("a record round-trips through JSON and describes format v2", () => {
  const record = buildRecoveryRecord(settings, { appId: APP, appUrl: "https://example.org/", now: new Date("2026-11-25T10:00:00Z") });
  assert.equal(record.schema, "local-first-recovery/2");
  assert.equal(record.createdAt, "2026-11-25T10:00:00.000Z");
  assert.equal(record.keyGeneration, 1);
  assert.deepEqual(record.format, {
    version: 2,
    kdf: "HKDF-SHA256",
    salt: "local-first-repo-sync/v2",
    cipher: "AES-256-GCM",
    ivBytes: 12,
    tagBytes: 16,
    keyCheckBytes: 4,
  });
  assert.deepEqual(parseRecoveryRecord(recoveryRecordToJSON(record)), record);
  assert.match(recoveryRecordToText(record), /Secret:\s+s{22}/);
});

test("bad, missing or newer records are refused in plain language (R9)", () => {
  const good = buildRecoveryRecord(settings, { appId: APP });
  assert.throws(() => parseRecoveryRecord("{nope"), /not a recovery record/);
  assert.throws(() => parseRecoveryRecord({}), /not a recovery record/);
  assert.throws(() => parseRecoveryRecord({ ...good, schema: "local-first-recovery/1" }), /newer/);
  assert.throws(() => parseRecoveryRecord({ ...good, schema: "local-first-recovery/3" }), /newer/);
  assert.throws(() => parseRecoveryRecord({ ...good, repo: "nonsense" }), /repository/);
  assert.throws(() => parseRecoveryRecord({ ...good, secret: "short" }), /secret/);
  assert.throws(() => parseRecoveryRecord({ ...good, project: "../x" }), /project/);
  assert.throws(() => parseRecoveryRecord({ ...good, app: "Not An App" }), /app/);
  assert.throws(() => parseRecoveryRecord({ ...good, host: "gitlab" }), /host/);
  assert.throws(() => parseRecoveryRecord({ ...good, format: { version: 3 } }), /format/);
  assert.throws(() => parseRecoveryRecord({ ...good, keyGeneration: 2 }), /key version/);
});

test("a record whose format contradicts its version is refused, so it cannot steer key derivation (§9.10, R10)", () => {
  const good = buildRecoveryRecord(settings, { appId: APP });
  for (const [field, value] of [
    ["kdf", "PBKDF2-SHA256"],
    ["salt", "squirrel-tracks-github-sync-v1"],
    ["cipher", "AES-128-GCM"],
    ["ivBytes", 16],
  ])
    assert.throws(() => parseRecoveryRecord({ ...good, format: { ...good.format, [field]: value } }), new RegExp(field));
  // Fields left out are fine: they are descriptive only, and the version alone decides.
  assert.equal(parseRecoveryRecord({ ...good, format: { version: 2 } }).format.version, 2);
});

test("the challenge checks a few characters without showing the secret", () => {
  const secret = "abcdefghijklmnopqrstuv";
  let n = 0;
  const positions = pickChallengePositions(secret, () => (n += 5) % secret.length);
  assert.equal(positions.length, 4);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  const right = positions.map((p) => secret[p - 1]).join("");
  assert.equal(checkChallengeAnswer(secret, positions, right), true);
  assert.equal(checkChallengeAnswer(secret, positions, right.split("").reverse().join("")), false);
  assert.equal(checkChallengeAnswer(secret, positions, ""), false);
});

test("reminders: due until verified, quiet when snoozed, due again after 90 days", () => {
  const storage = memoryStorage();
  const reminder = new RecoveryReminder({ storage, appId: APP });
  const day = new Date("2026-11-25T10:00:00Z");
  assert.equal(reminder.due(day), true);
  reminder.snooze(day);
  assert.equal(reminder.due(new Date(day.getTime() + 3 * 86400000)), false);
  assert.equal(reminder.due(new Date(day.getTime() + 8 * 86400000)), true);
  reminder.markVerified(day);
  assert.equal(reminder.due(new Date(day.getTime() + 30 * 86400000)), false);
  assert.equal(reminder.due(new Date(day.getTime() + 91 * 86400000)), true);
  assert.doesNotMatch(storage.getItem(`${APP}:recovery-reminder`), /secret/);
});

test("a fresh browser restores everything from the record and a new token", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("hoard acorns");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const record = buildRecoveryRecord(a.sync.settings, { appId: APP });

  const fresh = device(github); // everything else is lost
  await assert.rejects(
    fresh.sync.connect({ repo: REPO, token: TOKEN }),
    /already holds data/,
    "without the record the repository cannot be joined",
  );
  fresh.sync.joinFromRecord(parseRecoveryRecord(recoveryRecordToJSON(record)));
  assert.equal(fresh.sync.needsToken(), true);
  await fresh.sync.connect({ repo: REPO, token: TOKEN });
  assert.equal(fresh.sync.status().state, "ok");
  assert.deepEqual(fresh.keys(), ["hoard acorns"]);
});

test("a lost token with the secret intact keeps the key for the same repository", async () => {
  const github = new FakeGitHub();
  const a = device(github);
  a.set("keep");
  await a.sync.connect({ repo: REPO, token: TOKEN });
  const secret = a.sync.settings.secret;
  await a.sync.connect({ repo: REPO, token: TOKEN }); // token renewed
  assert.equal(a.sync.settings.secret, secret);
});

test("a record for an unsupported version is refused by joinFromRecord", () => {
  const a = device(new FakeGitHub());
  assert.throws(() => a.sync.joinFromRecord({ schema: "local-first-recovery/1" }), /can't be used/);
  assert.equal(a.sync.settings, null);
});

test("the text from Copy as text can be pasted back to restore", () => {
  const record = buildRecoveryRecord(
    { repo: REPO, project: APP, secret: "kpU7NPAJrkV3XLKc8iAZbA" },
    { appId: APP, appUrl: "http://localhost:5000/", now: new Date("2026-11-25T21:10:19.675Z") },
  );
  assert.deepEqual(parseRecoveryRecord(recoveryRecordToText(record)), record);
  // Only the key-value lines, as a user might select them.
  const lines = recoveryRecordToText(record).split("\n").slice(3, 12).join("\n");
  assert.equal(parseRecoveryRecord(lines).secret, "kpU7NPAJrkV3XLKc8iAZbA");
  // An empty project and an empty app URL survive the text form too.
  const root = buildRecoveryRecord({ ...record, project: "" }, { appId: APP, now: new Date(record.createdAt) });
  assert.deepEqual(parseRecoveryRecord(recoveryRecordToText(root)), root);
});

test("a damaged status does not switch the reminder off", () => {
  const map = new Map([[`${APP}:recovery-reminder`, '{"verifiedAt":"garbage","snoozedUntil":"x"}']]);
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: () => {} };
  assert.equal(new RecoveryReminder({ storage, appId: APP }).due(new Date("2026-12-12")), true);
});

test("a backup carries its metadata; bare states and an app's older header line are accepted", () => {
  const state = new Uint8Array([1, 2, 3]);
  const now = new Date("2026-12-15T00:00:00Z");
  const { meta, state: back } = unwrapBackup(wrapBackup(state, { app: APP, now, version: "1.2" }));
  assert.deepEqual(meta, { app: APP, createdAt: now.toISOString(), appVersion: "1.2" });
  assert.deepEqual(back, state);
  assert.deepEqual(unwrapBackup(state), { meta: null, state });
  const older = new Uint8Array([...new TextEncoder().encode('OLDAPP1\n{"app":"x"}\n'), 9]);
  assert.deepEqual(unwrapBackup(older, { headers: ["OLDAPP1\n"] }), { meta: { app: "x" }, state: new Uint8Array([9]) });
  assert.throws(() => unwrapBackup(new TextEncoder().encode("local-first-backup/1\n{broken")), /damaged/);
});

test("a record with a known schema but an unknown format version is unsupported, not invalid (R9, SPEC.md §12)", () => {
  const a = device(new FakeGitHub());
  const good = buildRecoveryRecord(settings, { appId: APP });
  assert.throws(() => a.sync.joinFromRecord({ ...good, format: { version: 3 } }), { code: "record-unsupported" });
  assert.throws(() => a.sync.joinFromRecord({ ...good, schema: "local-first-recovery/3" }), { code: "record-unsupported" });
  // A record we know but that is wrong or contradicts itself (R10) is invalid.
  assert.throws(() => a.sync.joinFromRecord({ ...good, format: { ...good.format, kdf: "PBKDF2-SHA256" } }), { code: "record-invalid" });
  assert.throws(() => a.sync.joinFromRecord({ ...good, repo: "nonsense" }), { code: "record-invalid" });
});
