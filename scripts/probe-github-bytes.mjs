// Diagnostic: does GitHub return a file's bytes exactly? Written 2026-12-15 after probe-github-requests.mjs
// showed bytes changing between devices (docs/design-notes.md §20). It uploads all 256 byte values, and an
// empty sealed state under a random throwaway secret, then compares what was sent, what GitHub stored (the
// contents API's JSON `content`), each contents-API download form, and transport.read (the git blobs API).
//
// Its finding: the 256-value file (it has a zero byte) came back exactly; the sealed file (no zero byte) was
// stored exactly but served by the contents API converted from Windows-1252 to UTF-8, 43 bytes as 60, in
// raw and JSON forms alike. Since the fix, its transport.read line should say "same as written: true".
//
// The data is made up, so printing bytes is safe; the token is never printed. Needs the same two variables
// as test/real-github.test.mjs, and a private repository kept for testing:
//
//   node scripts/probe-github-bytes.mjs > probe-bytes.log 2>&1
//
// It deletes its files at the end (integration/probe-<time>-<random>-bytes/devices); the commits stay.
import { randomBytes } from "node:crypto";
import { GitHubTransport } from "../src/transports/github.js";
import * as format from "../src/format.js";

const repo = process.env.REPO_SYNC_TEST_REPO;
const token = process.env.REPO_SYNC_TEST_TOKEN;
if (!repo || !token) throw new Error("set REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN");

const hex = (bytes, max = 48) =>
  [...bytes.slice(0, max)].map((b) => b.toString(16).padStart(2, "0")).join(" ") + (bytes.length > max ? " …" : "");
const run = `probe-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(2).toString("hex")}`;
const dir = `integration/${run}-bytes/devices`;

// Log exactly what goes up: the base64 in each PUT body, decoded.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (init.method === "PUT") {
    const body = JSON.parse(init.body);
    const sent = Buffer.from(body.content, "base64");
    console.log(`PUT ${new URL(url).pathname.split("/").pop()}: uploading ${sent.length} bytes: ${hex(sent)}`);
  }
  return realFetch(url, init);
};
const transport = new GitHubTransport({ repo, token });
if (!(await transport.verify()).private) throw new Error("the repository is public; stopping");

async function inspect(label, name, original, sha) {
  console.log(`\n== ${label}: ${original.length} bytes written: ${hex(original)}`);
  const path = `https://api.github.com/repos/${repo}/contents/${dir}/${name}`;
  const ask = (accept) =>
    realFetch(path, { headers: { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" } });

  // What GitHub stored, from the JSON form (base64 of the blob).
  const jsonResponse = await ask("application/vnd.github+json");
  const jsonText = await jsonResponse.text();
  try {
    const json = JSON.parse(jsonText);
    const stored = Buffer.from(json.content ?? "", "base64");
    console.log(`stored (JSON content): size field ${json.size}, encoding ${json.encoding}, ${stored.length} bytes, same as written: ${stored.equals(Buffer.from(original))}`);
    if (!stored.equals(Buffer.from(original))) console.log(`  stored: ${hex(stored)}`);
  } catch {
    console.log(`stored: the JSON form was not JSON (content-type ${jsonResponse.headers.get("content-type")}, ${jsonText.length} chars)`);
  }

  // Each raw download format, and what transport.read() (the one RepoSync uses) returns.
  for (const accept of ["application/vnd.github.raw+json", "application/vnd.github.raw"]) {
    const response = await ask(accept);
    const got = new Uint8Array(await response.arrayBuffer());
    const same = Buffer.from(got).equals(Buffer.from(original));
    console.log(
      `download Accept ${accept}: ${response.status}, content-type ${response.headers.get("content-type")},`,
      `content-encoding ${response.headers.get("content-encoding")}, ${got.length} bytes, same as written: ${same}`,
    );
    if (!same) console.log(`  got: ${hex(got)}`);
  }
  const viaTransport = await transport.read(dir, { name, sha });
  console.log(`transport.read: ${viaTransport.length} bytes, same as written: ${Buffer.from(viaTransport).equals(Buffer.from(original))}`);
}

// 1. Every byte value, in order.
const all = new Uint8Array(256).map((_, i) => i);
const allName = "00000000000000aa.bin";
const w1 = await transport.write(dir, allName, all, { message: "probe: all byte values" });
await inspect("all 256 byte values", allName, all, w1.sha);

// 2. A real sealed empty state, like device a's first file, under a throwaway secret.
const secret = randomBytes(16).toString("base64url");
const sealedName = "00000000000000bb.bin";
const sealed = await format.seal({
  secret, appId: "repo-sync-it", project: "probe", deviceId: "00000000000000bb", counter: 1,
  plaintext: new Uint8Array([0, 0]), iv: randomBytes(12),
});
const w2 = await transport.write(dir, sealedName, sealed, { message: "probe: sealed empty state" });
await inspect("sealed empty state", sealedName, sealed, w2.sha);

// Clean up.
await transport.remove(dir, allName, { sha: w1.sha, message: "probe: clean up" });
await transport.remove(dir, sealedName, { sha: w2.sha, message: "probe: clean up" });
console.log("\ncleaned up; done");
