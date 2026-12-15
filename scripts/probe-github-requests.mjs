// Diagnostic: how GitHub answers the calls RepoSync makes. Written 2026-12-15 when the first real-GitHub
// run failed (docs/design-notes.md §20). Part A measures how long a write takes to show in a listing and a
// download. Part B runs two devices with every request logged, and for any file a device cannot use, says
// which device's commit wrote it and whether its key check matches. It showed that writes were visible at
// once (no lag) and that a file's bytes changed between devices, which probe-github-bytes.mjs then explained.
//
// Prints status codes, timings, cache headers, file names, sizes and shas; never the token or a secret.
// Needs the same two variables as test/real-github.test.mjs, and a private repository kept for testing:
//
//   node scripts/probe-github-requests.mjs > probe.log 2>&1
//
// It deletes its files at the end (integration/probe-<time>-<random>-*/devices); the commits stay.
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { RepoSync } from "../src/repo-sync.js";
import { GitHubTransport } from "../src/transports/github.js";
import * as format from "../src/format.js";

const repo = process.env.REPO_SYNC_TEST_REPO;
const token = process.env.REPO_SYNC_TEST_TOKEN;
if (!repo || !token) throw new Error("set REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN");

const t0 = Date.now();
const ms = () => String(Date.now() - t0).padStart(6);
const run = `probe-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(2).toString("hex")}`;
const log = (...args) => console.log(ms(), ...args);

// Every request through here is logged: method, path, status, the ETag sent and received, and the
// headers that say whether a response came from a cache.
const realFetch = globalThis.fetch;
async function loggingFetch(url, init = {}) {
  const started = Date.now();
  const response = await realFetch(url, init);
  const h = response.headers;
  const sent = init.headers?.["If-None-Match"];
  const path = new URL(url).pathname.replace(`/repos/${repo}`, "") + new URL(url).search;
  log(
    `${init.method || "GET"} ${path} -> ${response.status} (${Date.now() - started} ms)`,
    sent ? `sent-etag=${sent}` : "",
    h.get("etag") ? `etag=${h.get("etag")}` : "",
    `cache-control=${h.get("cache-control")}`,
    h.get("age") ? `age=${h.get("age")}` : "",
    h.get("last-modified") ? `last-modified=${h.get("last-modified")}` : "",
  );
  return response;
}
globalThis.fetch = loggingFetch;
const transport = new GitHubTransport({ repo, token });

const verify = await transport.verify();
if (!verify.private) throw new Error("the repository is public; stopping");

// ── Part A: how long until a write shows in a listing and a download ──────────────────────────────
async function until(label, check, limit = 90_000) {
  const start = Date.now();
  for (let tries = 1; ; tries++) {
    if (await check()) return log(`A: ${label}: visible after ${Date.now() - start} ms, ${tries} tries`);
    if (Date.now() - start > limit) return log(`A: ${label}: NOT visible after ${limit} ms`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const dirA = `integration/${run}-freshness/devices`;
const name = "0123456789abcdef.bin";
log("A: listing a folder that does not exist yet");
await transport.list(dirA);
const first = await transport.write(dirA, name, new Uint8Array([1, 2, 3]), { message: "probe: create" });
log(`A: wrote ${name}, sha ${first.sha}`);
await until("new file in listing", async () => (await transport.list(dirA)).files.some((f) => f.sha === first.sha));
await until("new file download", async () => {
  try {
    const entry = (await transport.list(dirA)).files.find((f) => f.name === name);
    return entry ? (await transport.read(dirA, entry)).length === 3 : false;
  } catch (error) {
    log(`A: download failed: ${error.code}`);
    return false;
  }
});
const { etag } = await transport.list(dirA);
const second = await transport.write(dirA, name, new Uint8Array([4, 5, 6, 7]), { sha: first.sha, message: "probe: replace" });
log(`A: replaced ${name}, sha ${second.sha}`);
await until("replacement in conditional listing (not 304)", async () => {
  const listing = await transport.list(dirA, { etag });
  return !listing.unchanged && listing.files.some((f) => f.sha === second.sha);
});
await until("replacement download", async () => (await transport.read(dirA, { name, sha: second.sha })).length === 4);

// ── Part B: the large-state test, with every request logged ───────────────────────────────────────
const project = `integration/${run}-large`;
const secret = randomBytes(16).toString("base64url");
const memoryStorage = () => {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
};
function device(label) {
  const doc = new Y.Doc();
  const sync = new RepoSync({ appId: "repo-sync-it", project, Y, doc, storage: memoryStorage(), backgroundSync: false });
  return { label, sync, items: doc.getMap("items") };
}
async function join(d) {
  d.sync.joinFromLink(`#${new URLSearchParams({ repo, project, secret })}`);
  log(`B: ${d.label} connecting`);
  await d.sync.connect({ repo, token });
  log(`B: ${d.label} is device ${d.sync.settings.deviceId}; status ${d.sync.status().state}/${d.sync.status().code}`);
}
const a = device("a");
const b = device("b");
await join(a);
await join(b);
a.items.set(`big:${randomBytes(1_150_000).toString("base64")}`, true);
log("B: a syncing the large state");
await a.sync.sync();
log(`B: a status ${a.sync.status().state}/${a.sync.status().code}`);
log(`B: a unusable files: ${JSON.stringify(a.sync.unusableFiles())}`);
log("B: b syncing");
await b.sync.sync();
log(`B: b status ${b.sync.status().state}/${b.sync.status().code}; b has the large state: ${[...b.items.keys()].some((k) => k.startsWith("big:"))}`);

// For each file a could not use: who wrote it (the commit message names the device), its size, and
// whether its key check matches this project's key. Only "matches: yes/no" is printed, not the bytes.
const dirB = `${project}/devices`;
const expected = await format.deriveKeyCheck(secret, { appId: "repo-sync-it", project });
for (const { name: file, outcome } of [...a.sync.unusableFiles(), ...b.sync.unusableFiles()]) {
  const entry = (await transport.list(dirB)).files.find((f) => f.name === file);
  const bytes = await transport.read(dirB, entry);
  const response = await realFetch(
    `https://api.github.com/repos/${repo}/commits?path=${encodeURIComponent(`${dirB}/${file}`)}&per_page=5`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" } },
  );
  const commits = (await response.json()).map((c) => c.commit.message);
  const keyCheck = bytes.slice(1, 1 + format.KEY_CHECK_BYTES);
  log(
    `B: unusable ${file} (${outcome}): ${bytes.length} bytes, version byte ${bytes[0]},`,
    `key check matches this project: ${keyCheck.every((v, i) => v === expected[i]) ? "yes" : "no"},`,
    `commits: ${JSON.stringify(commits)}`,
  );
}

// ── Clean up ───────────────────────────────────────────────────────────────────────────────────────
for (const d of [a, b]) d.sync.stop();
for (const dir of [dirA, dirB]) {
  const { files = [] } = await transport.list(dir);
  for (const file of files) await transport.remove(dir, file.name, { sha: file.sha, message: "probe: clean up" });
  log(`cleaned ${dir}: ${files.length} files`);
}
log("done");
