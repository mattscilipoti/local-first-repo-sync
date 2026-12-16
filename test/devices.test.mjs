// The devices CLI against the fake GitHub. Ported from Squirrel Tracks' devices.test.cjs (commit 3301357),
// changed for format v2 (--app, REPO_SYNC_LINK, `repo=` links, `/2` records).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { run, parseArgs, parseLink } from "../src/cli/devices.js";
import { FakeGitHub, TOKEN, REPO } from "../src/testing/fake-github.js";
import { buildRecoveryRecord, recoveryRecordToJSON, unwrapBackup } from "../src/recovery.js";
import { APP, SECRET_Z, device, keysOfState, linkFor, seedOwnFile } from "./helpers.js";

/** A real app device syncing into the fake repository. */
async function appDevice(github, { secret } = {}) {
  const d = device(github);
  d.set("writing");
  if (secret) d.sync.joinFromLink(linkFor(secret));
  await d.sync.connect({ repo: REPO, token: TOKEN });
  return d;
}

/** Two good devices plus one stray file written under another key. */
async function scenario() {
  const github = new FakeGitHub();
  const a = await appDevice(github);
  const link = a.sync.syncLink("https://example.org/");
  const b = device(github);
  b.sync.joinFromLink(link.slice(link.indexOf("#")));
  await b.sync.connect({ repo: REPO, token: TOKEN });
  // The stray device has a different key: it joins by its own link first, so connect() keeps that key.
  const stray = device(github);
  await seedOwnFile(github, stray, SECRET_Z); // since R13 a device with a doubtful key writes no first file
  stray.sync.joinFromLink(linkFor(SECRET_Z));
  await stray.sync.connect({ repo: REPO, token: TOKEN }); // same repository and project, so R5 does not apply
  return { github, link, names: [...github.files.keys()] };
}

function runCli(args, { github, env = {}, answers = [] } = {}) {
  let output = "";
  const prompts = [];
  return run({
    argv: args,
    env: { GITHUB_TOKEN: TOKEN, ...env },
    fetch: github?.fetch,
    stdout: { write: (text) => (output += text) },
    confirm: async (question) => {
      prompts.push(question);
      return answers.shift() ?? "";
    },
  }).then((code) => ({ code, output, prompts }));
}

const tempDir = () => mkdtempSync(joinPath(tmpdir(), "repo-sync-recover-"));
const readBackup = (file) => {
  const { meta, state } = unwrapBackup(new Uint8Array(readFileSync(file)));
  return { meta, keys: keysOfState(state) };
};

test("parses arguments and sync links", () => {
  assert.deepEqual(parseArgs(["delete", "me/repo", "0123456789abcdef", "--force", "--app", APP]), {
    command: "delete",
    repo: "me/repo",
    names: ["0123456789abcdef.bin"],
    flags: { force: true, app: APP },
  });
  assert.throws(() => parseArgs(["list", "--nope"]), /Unknown option/);
  assert.throws(() => parseArgs(["list", "what is this"]), /Do not understand/);
  const secret = "s".repeat(22);
  assert.deepEqual(parseLink(`https://x.org/app/#repo=me/repo&secret=${secret}`), { repo: "me/repo", secret, project: "" });
  assert.deepEqual(parseLink(`https://x.org/#repo=me/repo&project=${APP}&secret=${secret}`), {
    repo: "me/repo",
    secret,
    project: APP,
  });
  assert.equal(parseLink(`https://x.org/#repo=me/repo&secret=${secret}&project=../x`), null);
  assert.equal(parseLink(`https://x.org/#github=me/repo&secret=${secret}`), null, "the old v1 form");
  assert.equal(parseLink("https://x.org/#repo=bad&secret=short"), null);
  assert.equal(parseLink(""), null);
});

test("needs a token, a repository, a project and a recognised command", async () => {
  assert.equal((await runCli(["list", REPO, "--app", APP], { env: { GITHUB_TOKEN: "" } })).code, 2);
  assert.equal((await runCli(["list"])).code, 2);
  const noProject = await runCli(["list", REPO]);
  assert.equal(noProject.code, 2);
  assert.match(noProject.output, /--app <appId> or --project/);
  const unknown = await runCli(["frobnicate", REPO]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.output, /Unknown command/);
  assert.equal((await runCli(["--help"])).code, 0);
});

test("a link without --app is refused, because the key depends on the app", async () => {
  const { github, link } = await scenario();
  const result = await runCli(["list", REPO], { github, env: { REPO_SYNC_LINK: link } });
  assert.equal(result.code, 2);
  assert.match(result.output, /--app/);
});

test("list shows every device file with size, date and readability", async () => {
  const { github, link, names } = await scenario();
  const result = await runCli(["list", REPO, "--app", APP], { github, env: { REPO_SYNC_LINK: link } });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /3 device files/);
  for (const name of names) assert.ok(result.output.includes(name), name);
  assert.equal((result.output.match(/ readable/g) || []).length, 2);
  assert.equal((result.output.match(/UNREADABLE \(different key\)/g) || []).length, 1);
  assert.match(result.output, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
});

test("list without the link works but cannot tell what is readable", async () => {
  const { github } = await scenario();
  const result = await runCli(["list", REPO, "--app", APP], { github });
  assert.equal(result.code, 0);
  assert.match(result.output, /not checked/);
  assert.match(result.output, /REPO_SYNC_LINK/);
});

test("list of a repository with no device files says so", async () => {
  const result = await runCli(["list", REPO, "--app", APP], { github: new FakeGitHub() });
  assert.equal(result.code, 0);
  assert.match(result.output, /0 device files/);
});

test("bad tokens and mismatched links give a plain error", async () => {
  const github = new FakeGitHub();
  github.token = "github_pat_" + "q".repeat(30);
  const rejected = await runCli(["list", REPO, "--app", APP], { github });
  assert.equal(rejected.code, 1);
  assert.match(rejected.output, /rejected the access token/);
  const link = `https://x.org/#repo=me/other&secret=${"s".repeat(22)}`;
  const mismatch = await runCli(["list", REPO, "--app", APP], { github: new FakeGitHub(), env: { REPO_SYNC_LINK: link } });
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.output, /for me\/other, not me\/sync-data/);
});

test("--unreadable removes only files that cannot be decrypted, after confirmation", async () => {
  const { github, link, names } = await scenario();
  const before = new Set(names);
  const env = { REPO_SYNC_LINK: link };
  const args = ["delete", REPO, "--unreadable", "--app", APP];

  const declined = await runCli(args, { github, env, answers: ["wrong/repo"] });
  assert.equal(declined.code, 1);
  assert.match(declined.output, /Not confirmed/);
  assert.equal(github.files.size, 3);

  const done = await runCli(args, { github, env, answers: [REPO] });
  assert.equal(done.code, 0, done.output);
  assert.equal(github.files.size, 2);
  assert.equal(done.prompts.length, 1);
  const gone = [...before].filter((name) => !github.files.has(name));
  assert.equal(gone.length, 1);
  assert.ok(done.output.includes(`deleted ${gone[0]}`));
  // What is left is still readable by the devices that own it.
  const after = await runCli(["list", REPO, "--app", APP], { github, env });
  assert.equal((after.output.match(/UNREADABLE/g) || []).length, 0);
});

test("readable device files need --force, and without the link every file does", async () => {
  const { github, link, names } = await scenario();
  const env = { REPO_SYNC_LINK: link };
  const readable = (await runCli(["list", REPO, "--app", APP], { github, env })).output
    .split("\n")
    .find((line) => line.includes(" readable"))
    .trim()
    .split(" ")[0];
  assert.ok(names.includes(readable));

  const refused = await runCli(["delete", REPO, readable, "--yes", "--app", APP], { github, env });
  assert.equal(refused.code, 1);
  assert.match(refused.output, /Refusing to delete/);
  assert.equal(github.files.size, 3);

  const blind = await runCli(["delete", REPO, readable, "--yes", "--app", APP], { github });
  assert.equal(blind.code, 1, "unknown readability counts as risky");

  const forced = await runCli(["delete", REPO, readable, "--yes", "--force", "--app", APP], { github, env });
  assert.equal(forced.code, 0);
  assert.equal(github.files.size, 2);
});

test("a format v1 file is listed as v1, not 'unreadable', and needs --force to delete", async () => {
  // Squirrel Tracks' old files: v2 code cannot read them (SPEC.md §5 calls them malformed), but they
  // decrypt with the old app's key and may be the only copy of old data.
  const { github, link, names } = await scenario();
  const old = github.files.get(names[0]);
  old.bytes = Uint8Array.from([1, ...old.bytes.slice(1)]);
  const env = { REPO_SYNC_LINK: link };
  const listed = await runCli(["list", REPO, "--app", APP], { github, env });
  assert.match(listed.output, new RegExp(`${names[0]}.*format v1`));
  await runCli(["delete", REPO, "--unreadable", "--yes", "--app", APP], { github, env });
  assert.ok(github.files.has(names[0]), "--unreadable left the v1 file alone");
  const named = await runCli(["delete", REPO, names[0], "--yes", "--app", APP], { github, env });
  assert.equal(named.code, 1);
  assert.match(named.output, /Refusing to delete/);
  const forced = await runCli(["delete", REPO, names[0], "--yes", "--force", "--app", APP], { github, env });
  assert.equal(forced.code, 0);
  assert.equal(github.files.has(names[0]), false, "--force deletes it");
});

test("a file from a newer format version is not 'unreadable' and needs --force to delete", async () => {
  const { github, link, names } = await scenario();
  const newer = github.files.get(names[0]);
  newer.bytes = Uint8Array.from(newer.bytes);
  newer.bytes[0] = 3;
  const env = { REPO_SYNC_LINK: link };
  const listed = await runCli(["list", REPO, "--app", APP], { github, env });
  assert.match(listed.output, new RegExp(`${names[0]}.*newer app version`));
  await runCli(["delete", REPO, "--unreadable", "--yes", "--app", APP], { github, env });
  assert.ok(github.files.has(names[0]), "--unreadable left the newer file alone");
  const named = await runCli(["delete", REPO, names[0], "--yes", "--app", APP], { github, env });
  assert.equal(named.code, 1);
  assert.match(named.output, /Refusing to delete/);
});

test("--dry-run changes nothing, and --yes skips the question", async () => {
  const { github, link } = await scenario();
  const env = { REPO_SYNC_LINK: link };
  const dry = await runCli(["delete", REPO, "--unreadable", "--dry-run", "--app", APP], { github, env });
  assert.equal(dry.code, 0);
  assert.match(dry.output, /Dry run/);
  assert.equal(github.files.size, 3);
  assert.equal(dry.prompts.length, 0);

  const yes = await runCli(["delete", REPO, "--unreadable", "--yes", "--app", APP], { github, env });
  assert.equal(yes.code, 0);
  assert.equal(yes.prompts.length, 0);
  assert.equal(github.files.size, 2);
});

test("misuse of delete is explained and deletes nothing", async () => {
  const { github, link } = await scenario();
  const needsLink = await runCli(["delete", REPO, "--unreadable", "--app", APP], { github });
  assert.equal(needsLink.code, 2);
  assert.match(needsLink.output, /needs REPO_SYNC_LINK/);

  const missing = await runCli(["delete", REPO, "ffffffffffffffff.bin", "--yes", "--app", APP], {
    github,
    env: { REPO_SYNC_LINK: link },
  });
  assert.equal(missing.code, 1);
  assert.match(missing.output, /not in me\/sync-data/);

  const nothing = await runCli(["delete", REPO, "--unreadable", "--yes", "--app", APP], {
    github: new FakeGitHub(),
    env: { REPO_SYNC_LINK: link },
  });
  assert.equal(nothing.code, 0);
  assert.match(nothing.output, /Nothing to delete/);
  assert.equal(github.files.size, 3);
});

// ── recover ────────────────────────────────────────────────────────────────

test("recover merges every readable device file into a backup and changes nothing", async () => {
  const { github, link } = await scenario();
  const out = joinPath(tempDir(), "restored.backup");
  const before = [...github.files.values()].map((f) => f.sha).sort();
  const result = await runCli(["recover", REPO, "--out", out, "--app", APP], { github, env: { REPO_SYNC_LINK: link } });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /skipped .*unreadable: \(different key\)/);
  assert.match(result.output, /Wrote .* from 2 device files/);
  const { meta, keys } = readBackup(out);
  assert.equal(meta.app, APP);
  assert.ok(meta.createdAt);
  assert.deepEqual(keys, ["writing"]);
  assert.deepEqual([...github.files.values()].map((f) => f.sha).sort(), before);
});

test("recover works from a recovery record file and refuses a wrong key", async () => {
  const { github, link } = await scenario();
  const dir = tempDir();
  const secret = new URLSearchParams(link.slice(link.indexOf("#") + 1)).get("secret");
  const record = joinPath(dir, "record.json");
  writeFileSync(record, recoveryRecordToJSON(buildRecoveryRecord({ repo: REPO, project: APP, secret }, { appId: APP })));
  const out = joinPath(dir, "ok.backup");
  const ok = await runCli(["recover", "--record", record, "--out", out], { github });
  assert.equal(ok.code, 0, ok.output);

  const wrong = joinPath(dir, "wrong.json");
  writeFileSync(wrong, recoveryRecordToJSON(buildRecoveryRecord({ repo: REPO, project: APP, secret: "q".repeat(22) }, { appId: APP })));
  const bad = await runCli(["recover", "--record", wrong, "--out", joinPath(dir, "no")], { github });
  assert.equal(bad.code, 1);
  assert.match(bad.output, /No file could be read/);
  assert.equal(existsSync(joinPath(dir, "no")), false);

  const otherApp = await runCli(["recover", "--record", record, "--out", out, "--app", "other-app"], { github });
  assert.equal(otherApp.code, 2);
  assert.match(otherApp.output, /for the app "test-app", not "other-app"/);

  assert.equal((await runCli(["recover", "--out", out, "--app", APP], { github })).code, 2);
  assert.equal((await runCli(["recover", "--record", joinPath(dir, "missing")], { github })).code, 2);
});

test("recover --at returns the repository as it was at an older date or commit", async () => {
  const github = new FakeGitHub();
  const times = ["2026-11-20T10:00:00Z", "2026-11-21T10:00:00Z", "2026-11-22T10:00:00Z"];
  let step = 0;
  github.now = () => new Date(times[Math.min(step, times.length - 1)]);
  const d = device(github);
  d.set("good data");
  await d.sync.connect({ repo: REPO, token: TOKEN }); // commit on the 20th
  step = 1;
  d.set("mistake");
  await d.sync.sync(); // commit on the 21st
  step = 2;
  const env = { REPO_SYNC_LINK: d.sync.syncLink("https://example.org/") };
  const dir = tempDir();

  const head = joinPath(dir, "head.backup");
  await runCli(["recover", "--out", head, "--app", APP], { github, env });
  assert.deepEqual(readBackup(head).keys, ["good data", "mistake"]);

  const old = joinPath(dir, "old.backup");
  const byDate = await runCli(["recover", "--out", old, "--at", "2026-11-20T23:00:00Z", "--app", APP], { github, env });
  assert.equal(byDate.code, 0, byDate.output);
  assert.deepEqual(readBackup(old).keys, ["good data"]);

  const old2 = joinPath(dir, "old2.backup");
  const sha = github.history[0].sha;
  assert.equal((await runCli(["recover", "--out", old2, "--at", sha, "--app", APP], { github, env })).code, 0);
  assert.deepEqual(readBackup(old2).keys, ["good data"]);

  const early = await runCli(["recover", "--out", old, "--at", "2026-01-01", "--app", APP], { github, env });
  assert.equal(early.code, 1);
  assert.match(early.output, /no commit at or before/);
});

test("recover reports a newer-version file and warns it was left out", async () => {
  const { github, link, names } = await scenario();
  const newer = github.files.get(names[0]);
  newer.bytes = Uint8Array.from(newer.bytes);
  newer.bytes[0] = 3;
  const out = joinPath(tempDir(), "restored.backup");
  const result = await runCli(["recover", REPO, "--out", out, "--app", APP], { github, env: { REPO_SYNC_LINK: link } });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, new RegExp(`skipped ${names[0]} \\(written by a newer app`));
  assert.doesNotMatch(result.output, new RegExp(`skipped ${names[0]} \\(unreadable`));
  assert.match(result.output, /Warning: 1 file was written by a newer app version/);
});

test("list and recover work inside a project folder named by the link", async () => {
  const github = new FakeGitHub({ project: "shared/notes" });
  const d = device(github, { project: "shared/notes" });
  d.set("writing");
  await d.sync.connect({ repo: REPO, token: TOKEN });
  const link = d.sync.syncLink("https://example.org/");
  assert.match(link, /project=shared%2Fnotes/);

  const listed = await runCli(["list", REPO, "--app", APP], { github, env: { REPO_SYNC_LINK: link } });
  assert.equal(listed.code, 0, listed.output);
  assert.match(listed.output, /1 device file in shared\/notes\/devices/);
  assert.match(listed.output, /readable/);

  const byApp = await runCli(["list", REPO, "--app", APP], { github });
  assert.match(byApp.output, /0 device files in test-app\/devices/, "with no link, the app's own folder");
  const byProject = await runCli(["list", REPO, "--project", "shared/notes"], { github });
  assert.match(byProject.output, /1 device file/);
  const root = await runCli(["list", REPO, "--project", ""], { github });
  assert.match(root.output, /0 device files in devices/, "the repository root holds none");

  const out = joinPath(tempDir(), "p.backup");
  const recovered = await runCli(["recover", REPO, "--out", out, "--app", APP], { github, env: { REPO_SYNC_LINK: link } });
  assert.equal(recovered.code, 0, recovered.output);
  assert.deepEqual(readBackup(out).keys, ["writing"]);
});
