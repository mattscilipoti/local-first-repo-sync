const assert = require("node:assert/strict");
const { test } = require("node:test");
const Y = require("yjs");
const GitHubSync = require("../web-frontend/js/github-sync.js");
const DataStore = require("../web-frontend/js/store.js");
const { FakeGitHub, TOKEN, REPO } = require("./fake-github.cjs");
const { run, parseArgs, parseLink } = require("./devices.cjs");

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

let ids = 0;
/** A real app device syncing into the fake repository. */
async function appDevice(github, { secret } = {}) {
  const doc = new Y.Doc();
  const store = new DataStore(Y, doc, { idFactory: () => `t${++ids}` });
  store.createTask("Writing");
  const sync = new GitHubSync({
    Y,
    doc,
    storage: memoryStorage(),
    fetch: github.fetch,
    autoSchedule: false,
  });
  if (secret)
    sync.joinFromHash(`#github=${REPO}&secret=${secret}&project=squirrel-tracks`);
  await sync.connect({ repo: REPO, token: TOKEN });
  return sync;
}

/** Two good devices plus one stray file written under another key. */
async function scenario() {
  const github = new FakeGitHub();
  const a = await appDevice(github);
  const link = a.link("https://example.org/");
  const b = new GitHubSync({
    Y,
    doc: new Y.Doc(),
    storage: memoryStorage(),
    fetch: github.fetch,
    autoSchedule: false,
  });
  b.joinFromHash(link.slice(link.indexOf("#")));
  await b.connect({ repo: REPO, token: TOKEN });
  await appDevice(new FakeGitHubSharing(github), { secret: "z".repeat(22) });
  return { github, link, names: [...github.files.keys()] };
}

// The stray device talks to the same files but encrypts with a different key.
function FakeGitHubSharing(github) {
  return { fetch: github.fetch };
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

test("parses arguments and sync links", () => {
  assert.deepEqual(parseArgs(["delete", "me/repo", "0123456789abcdef", "--force"]), {
    command: "delete",
    repo: "me/repo",
    names: ["0123456789abcdef.bin"],
    flags: { force: true },
  });
  assert.throws(() => parseArgs(["list", "--nope"]), /Unknown option/);
  assert.throws(() => parseArgs(["list", "what is this"]), /Do not understand/);
  const secret = "s".repeat(22);
  assert.deepEqual(parseLink(`https://x.org/app/#github=me/repo&secret=${secret}`), {
    repo: "me/repo",
    secret,
    project: "",
  });
  assert.deepEqual(
    parseLink(`https://x.org/#github=me/repo&secret=${secret}&project=squirrel-tracks`),
    { repo: "me/repo", secret, project: "squirrel-tracks" },
  );
  assert.equal(
    parseLink(`https://x.org/#github=me/repo&secret=${secret}&project=../x`),
    null,
  );
  assert.equal(parseLink("https://x.org/#github=bad&secret=short"), null);
  assert.equal(parseLink(""), null);
});

test("needs a token, a repository and a recognised command", async () => {
  assert.equal((await runCli(["list", REPO], { env: { GITHUB_TOKEN: "" } })).code, 2);
  assert.equal((await runCli(["list"])).code, 2);
  const unknown = await runCli(["frobnicate", REPO]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.output, /Unknown command/);
  assert.equal((await runCli(["--help"])).code, 0);
});

test("list shows every device file with size, date and readability", async () => {
  const { github, link, names } = await scenario();
  const result = await runCli(["list", REPO], { github, env: { ETT_SYNC_LINK: link } });
  assert.equal(result.code, 0);
  assert.match(result.output, /3 device files/);
  for (const name of names) assert.ok(result.output.includes(name), name);
  assert.equal((result.output.match(/ readable/g) || []).length, 2);
  assert.equal((result.output.match(/UNREADABLE/g) || []).length, 1);
  assert.match(result.output, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
});

test("list without the link works but cannot tell what is readable", async () => {
  const { github } = await scenario();
  const result = await runCli(["list", REPO], { github });
  assert.equal(result.code, 0);
  assert.match(result.output, /not checked/);
  assert.match(result.output, /ETT_SYNC_LINK/);
});

test("list of a repository with no device files says so", async () => {
  const result = await runCli(["list", REPO], { github: new FakeGitHub() });
  assert.equal(result.code, 0);
  assert.match(result.output, /0 device files/);
});

test("bad tokens and unknown repositories give a plain error", async () => {
  const github = new FakeGitHub();
  github.token = "github_pat_" + "q".repeat(30);
  const rejected = await runCli(["list", REPO], { github });
  assert.equal(rejected.code, 1);
  assert.match(rejected.output, /rejected the access token/);
  const link = `https://x.org/#github=me/other&secret=${"s".repeat(22)}`;
  const mismatch = await runCli(["list", REPO], {
    github: new FakeGitHub(),
    env: { ETT_SYNC_LINK: link },
  });
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.output, /for me\/other, not me\/squirrel-data/);
});

test("--unreadable removes only files that cannot be decrypted, after confirmation", async () => {
  const { github, link, names } = await scenario();
  const before = new Set(names);
  const env = { ETT_SYNC_LINK: link };

  const declined = await runCli(["delete", REPO, "--unreadable"], {
    github,
    env,
    answers: ["wrong/repo"],
  });
  assert.equal(declined.code, 1);
  assert.match(declined.output, /Not confirmed/);
  assert.equal(github.files.size, 3);

  const done = await runCli(["delete", REPO, "--unreadable"], {
    github,
    env,
    answers: [REPO],
  });
  assert.equal(done.code, 0);
  assert.equal(github.files.size, 2);
  assert.equal(done.prompts.length, 1);
  const gone = [...before].filter((name) => !github.files.has(name));
  assert.equal(gone.length, 1);
  assert.ok(done.output.includes(`deleted ${gone[0]}`));
  // What is left is still readable by the devices that own it.
  const after = await runCli(["list", REPO], { github, env });
  assert.equal((after.output.match(/UNREADABLE/g) || []).length, 0);
});

test("readable device files need --force, and without the link every file does", async () => {
  const { github, link, names } = await scenario();
  const env = { ETT_SYNC_LINK: link };
  const readable = (await runCli(["list", REPO], { github, env })).output
    .split("\n")
    .find((line) => line.includes(" readable"))
    .trim()
    .split(" ")[0];
  assert.ok(names.includes(readable));

  const refused = await runCli(["delete", REPO, readable, "--yes"], { github, env });
  assert.equal(refused.code, 1);
  assert.match(refused.output, /Refusing to delete/);
  assert.equal(github.files.size, 3);

  const blind = await runCli(["delete", REPO, readable, "--yes"], { github });
  assert.equal(blind.code, 1, "unknown readability counts as risky");

  const forced = await runCli(["delete", REPO, readable, "--yes", "--force"], {
    github,
    env,
  });
  assert.equal(forced.code, 0);
  assert.equal(github.files.size, 2);
});

test("--dry-run changes nothing, and --yes skips the question", async () => {
  const { github, link } = await scenario();
  const env = { ETT_SYNC_LINK: link };
  const dry = await runCli(["delete", REPO, "--unreadable", "--dry-run"], {
    github,
    env,
  });
  assert.equal(dry.code, 0);
  assert.match(dry.output, /Dry run/);
  assert.equal(github.files.size, 3);
  assert.equal(dry.prompts.length, 0);

  const yes = await runCli(["delete", REPO, "--unreadable", "--yes"], { github, env });
  assert.equal(yes.code, 0);
  assert.equal(yes.prompts.length, 0);
  assert.equal(github.files.size, 2);
});

test("misuse of delete is explained and deletes nothing", async () => {
  const { github, link } = await scenario();
  const needsLink = await runCli(["delete", REPO, "--unreadable"], { github });
  assert.equal(needsLink.code, 2);
  assert.match(needsLink.output, /needs ETT_SYNC_LINK/);

  const missing = await runCli(["delete", REPO, "ffffffffffffffff.bin", "--yes"], {
    github,
    env: { ETT_SYNC_LINK: link },
  });
  assert.equal(missing.code, 1);
  assert.match(missing.output, /not in me\/squirrel-data/);

  const nothing = await runCli(["delete", REPO, "--unreadable", "--yes"], {
    github: new FakeGitHub(),
    env: { ETT_SYNC_LINK: link },
  });
  assert.equal(nothing.code, 0);
  assert.match(nothing.output, /Nothing to delete/);
  assert.equal(github.files.size, 3);
});

// ── recover ────────────────────────────────────────────────────────────────

const os = require("node:os");
const fsp = require("node:fs");
const pathLib = require("node:path");
const Recovery = require("../web-frontend/js/recovery.js");

function tempDir() {
  return fsp.mkdtempSync(pathLib.join(os.tmpdir(), "ett-recover-"));
}

function readBackup(file) {
  const { meta, state } = Recovery.unwrapBackup(new Uint8Array(fsp.readFileSync(file)));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return { meta, store: new DataStore(Y, doc) };
}

test("recover merges every readable device file into a backup and changes nothing", async () => {
  const { github, link } = await scenario();
  const dir = tempDir();
  const out = pathLib.join(dir, "restored.ettbackup");
  const before = [...github.files.values()].map((f) => f.sha).sort();
  const result = await runCli(["recover", REPO, "--out", out], {
    github,
    env: { ETT_SYNC_LINK: link },
  });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /skipped .*unreadable/);
  assert.match(result.output, /Wrote .* from 2 device files/);
  const { meta, store } = readBackup(out);
  assert.ok(meta.createdAt);
  assert.deepEqual(store.readDay("2026-11-22").tasks, []);
  assert.deepEqual([...github.files.values()].map((f) => f.sha).sort(), before);
});

test("recover works from a recovery record file and refuses a wrong key", async () => {
  const { github, link } = await scenario();
  const dir = tempDir();
  const secret = new URLSearchParams(link.slice(link.indexOf("#") + 1)).get("secret");
  const record = pathLib.join(dir, "record.json");
  fsp.writeFileSync(
    record,
    Recovery.toJSON(Recovery.build({ repo: REPO, project: "squirrel-tracks", secret })),
  );
  const out = pathLib.join(dir, "ok.ettbackup");
  const ok = await runCli(["recover", "--record", record, "--out", out], { github });
  assert.equal(ok.code, 0, ok.output);

  const wrong = pathLib.join(dir, "wrong.json");
  fsp.writeFileSync(
    wrong,
    Recovery.toJSON(
      Recovery.build({ repo: REPO, project: "squirrel-tracks", secret: "q".repeat(22) }),
    ),
  );
  const bad = await runCli(
    ["recover", "--record", wrong, "--out", pathLib.join(dir, "no")],
    {
      github,
    },
  );
  assert.equal(bad.code, 1);
  assert.match(bad.output, /No file could be read/);
  assert.equal(fsp.existsSync(pathLib.join(dir, "no")), false);

  assert.equal((await runCli(["recover", "--out", out], { github })).code, 2);
  assert.equal(
    (await runCli(["recover", "--record", pathLib.join(dir, "missing")], { github }))
      .code,
    2,
  );
});

test("recover --at returns the repository as it was at an older date or commit", async () => {
  const github = new FakeGitHub();
  const times = ["2026-11-20T10:00:00Z", "2026-11-21T10:00:00Z", "2026-11-22T10:00:00Z"];
  let step = 0;
  github.now = () => new Date(times[Math.min(step, times.length - 1)]);
  const doc = new Y.Doc();
  const store = new DataStore(Y, doc, { idFactory: () => `h${++ids}` });
  const sync = new GitHubSync({
    Y,
    doc,
    storage: memoryStorage(),
    fetch: github.fetch,
    autoSchedule: false,
  });
  store.createTask("Good data");
  await sync.connect({ repo: REPO, token: TOKEN }); // commit on the 20th
  step = 1;
  store.createTask("Mistake");
  await sync.sync(); // commit on the 21st
  step = 2;
  const link = sync.link("https://example.org/");
  const env = { ETT_SYNC_LINK: link };
  const dir = tempDir();

  const head = pathLib.join(dir, "head.ettbackup");
  await runCli(["recover", "--out", head], { github, env });
  const tasksOf = (file) =>
    [...readBackup(file).store.taskNames.values()].map((v) => JSON.parse(v).name).sort();
  assert.deepEqual(tasksOf(head), ["Good data", "Mistake"]);

  const old = pathLib.join(dir, "old.ettbackup");
  const byDate = await runCli(["recover", "--out", old, "--at", "2026-11-20T23:00:00Z"], {
    github,
    env,
  });
  assert.equal(byDate.code, 0, byDate.output);
  assert.deepEqual(tasksOf(old), ["Good data"]);

  const sha = github.history[0].sha;
  const old2 = pathLib.join(dir, "old2.ettbackup");
  assert.equal(
    (await runCli(["recover", "--out", old2, "--at", sha], { github, env })).code,
    0,
  );
  assert.deepEqual(tasksOf(old2), ["Good data"]);

  const early = await runCli(["recover", "--out", old, "--at", "2026-01-01"], {
    github,
    env,
  });
  assert.equal(early.code, 1);
  assert.match(early.output, /no commit at or before/);
});

test("recover reports a newer-version file and warns it was left out", async () => {
  const { github, link, names } = await scenario();
  const newer = github.files.get(names[0]);
  newer.bytes = Uint8Array.from(newer.bytes);
  newer.bytes[0] = 2;
  const dir = tempDir();
  const out = pathLib.join(dir, "restored.ettbackup");
  const result = await runCli(["recover", REPO, "--out", out], {
    github,
    env: { ETT_SYNC_LINK: link },
  });
  assert.equal(result.code, 0, result.output);
  assert.match(
    result.output,
    new RegExp(`skipped ${names[0]} \\(written by a newer app`),
  );
  assert.doesNotMatch(result.output, new RegExp(`skipped ${names[0]} \\(unreadable`));
  assert.match(result.output, /Warning: 1 file was written by a newer app version/);
});

test("list and recover work inside a project folder, named by the link", async () => {
  const github = new FakeGitHub({ project: "squirrel-tracks" });
  const doc = new Y.Doc();
  const store = new DataStore(Y, doc, { idFactory: () => "t1" });
  store.createTask("Writing");
  const app = new GitHubSync({
    Y,
    doc,
    storage: memoryStorage(),
    fetch: github.fetch,
    autoSchedule: false,
  });
  await app.connect({ repo: REPO, token: TOKEN, project: "squirrel-tracks" });
  const link = app.link("https://example.org/");
  assert.match(link, /project=squirrel-tracks/);

  const listed = await runCli(["list", REPO], { github, env: { ETT_SYNC_LINK: link } });
  assert.equal(listed.code, 0, listed.output);
  assert.match(listed.output, /1 device file/);
  assert.match(listed.output, /readable/);

  const bare = await runCli(["list", REPO], { github });
  assert.match(bare.output, /1 device file/, "with no link, the app's own folder");
  const root = await runCli(["list", REPO, "--project", ""], { github });
  assert.match(root.output, /0 device files/, "the repository root holds none");

  const out = pathLib.join(tempDir(), "p.ettbackup");
  const recovered = await runCli(["recover", REPO, "--out", out], {
    github,
    env: { ETT_SYNC_LINK: link },
  });
  assert.equal(recovered.code, 0, recovered.output);
  assert.deepEqual(readBackup(out).store.readDay("2026-11-22").tasks, []);
});
