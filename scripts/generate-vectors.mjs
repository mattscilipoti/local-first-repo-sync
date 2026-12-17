// Regenerates test-vectors/*.json. Deterministic: fixed secret, fixed IVs, so the output
// only changes when the format does. Run: node scripts/generate-vectors.mjs
// A changed vector file is a wire-format change and needs a new format version.
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as f from "../reference/format.mjs";

const hex = (b) => Buffer.from(b).toString("hex");
const unhex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const text = new TextEncoder();

// What GitHub's blobs API returns for a file (SPEC.md §6): standard base64 with padding, broken into lines of
// 60 characters, each followed by "\n" (the last one too). Built here by hand, not with the package's decoder,
// so the vector does not depend on the code it checks. git's blob id is SHA-1 of "blob <size>\0" + the bytes.
const githubContent = (bytes) => (Buffer.from(bytes).toString("base64").match(/.{1,60}/g) ?? []).map((l) => l + "\n").join("");
// DataView is big-endian by default, whatever the machine's own byte order.
const counterBytes = (n) => { const b = Buffer.alloc(8); new DataView(b.buffer, b.byteOffset).setBigUint64(0, BigInt(n)); return b; };
const blobSha = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

const secret = "AAECAwQFBgcICQoLDA0ODw"; // the bytes 00..0f, base64url
const iv = (start) => Uint8Array.from({ length: 12 }, (_, i) => start + i);
const binary = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff);

const cases = [
  { name: "project-and-app", appId: "triplog", project: "triplog", deviceId: "0123456789abcdef", counter: 1, plaintext: text.encode("hello, triplog"), iv: iv(0x00) },
  { name: "empty-project-repo-root", appId: "squirrel-tracks", project: "", deviceId: "fedcba9876543210", counter: 42, plaintext: binary, iv: iv(0x10) },
  { name: "nested-project", appId: "picr", project: "deliverd/picr", deviceId: "00000000000000ff", counter: Number.MAX_SAFE_INTEGER, plaintext: text.encode('{"rows":[],"tombstones":[]}'), iv: iv(0x20) },
  { name: "empty-state", appId: "triplog", project: "triplog", deviceId: "0123456789abcdef", counter: 2, plaintext: new Uint8Array(0), iv: iv(0x30) },
];

const positive = [];
for (const c of cases) {
  const file = await f.seal({ secret, ...c });
  const keyCheck = await f.deriveKeyCheck(secret, c);
  positive.push({
    name: c.name,
    appId: c.appId,
    project: c.project,
    deviceId: c.deviceId,
    counter: c.counter,
    ivHex: hex(c.iv),
    plaintextHex: hex(c.plaintext),
    // The encrypted payload (SPEC.md §5): the 8-byte big-endian counter, then the state.
    payloadHex: hex(Buffer.concat([counterBytes(c.counter), c.plaintext])),
    keyHex: hex(await f.deriveKey(secret, c)),
    keyInfoHex: hex(f.keyInfo(c)),
    keyCheckInfoHex: hex(f.keyCheckInfo(c)),
    keyCheckHex: hex(keyCheck),
    additionalDataHex: hex(f.additionalData({ ...c, keyCheck })),
    fileHex: hex(file),
    blobSha: blobSha(file),
    githubContent: githubContent(file),
    path: `${c.project ? c.project + "/" : ""}devices/${c.deviceId}.bin`,
  });
}

// Negative cases are built from the first positive file.
const base = positive[0];
const baseFile = unhex(base.fileHex);
const flip = (file, at) => { const o = Uint8Array.from(file); o[at] ^= 1; return o; };
const ctx = { appId: base.appId, project: base.project, deviceId: base.deviceId };
// File layout: byte 0 version, 1-4 key check, 5-16 IV, 17.. ciphertext (counter + state) and tag.
const withByte = (at, value) => Uint8Array.from(baseFile, (b, i) => (i === at ? value : b));
const negative = [
  { name: "wrong-secret", secret: "AAECAwQFBgcICQoLDA0ODg", ...ctx, fileHex: base.fileHex, expect: "wrong-key" },
  { name: "wrong-project (file moved to another project)", secret, ...ctx, project: "other", fileHex: base.fileHex, expect: "wrong-key" },
  { name: "wrong-app", secret, ...ctx, appId: "picr", fileHex: base.fileHex, expect: "wrong-key" },
  { name: "wrong-device (file swapped between devices)", secret, ...ctx, deviceId: "fedcba9876543210", fileHex: base.fileHex, expect: "damaged" },
  { name: "flipped-key-check-bit", secret, ...ctx, fileHex: hex(flip(baseFile, 2)), expect: "wrong-key" },
  { name: "flipped-ciphertext-bit", secret, ...ctx, fileHex: hex(flip(baseFile, 20)), expect: "damaged" },
  { name: "flipped-iv-bit", secret, ...ctx, fileHex: hex(flip(baseFile, 7)), expect: "damaged" },
  { name: "flipped-tag-bit", secret, ...ctx, fileHex: hex(flip(baseFile, baseFile.length - 1)), expect: "damaged" },
  { name: "truncated-below-minimum", secret, ...ctx, fileHex: hex(baseFile.slice(0, 40)), expect: "malformed" },
  { name: "empty-file", secret, ...ctx, fileHex: "", expect: "malformed" },
  { name: "version-0", secret, ...ctx, fileHex: hex(withByte(0, 0)), expect: "malformed" },
  { name: "version-1-is-not-a-v2-file", secret, ...ctx, fileHex: hex(withByte(0, 1)), expect: "malformed" },
  { name: "version-3-is-newer", secret, ...ctx, fileHex: hex(withByte(0, 3)), expect: "newer" },
  { name: "version-255-is-newer", secret, ...ctx, fileHex: hex(withByte(0, 255)), expect: "newer" },
];

// Context-encoding ambiguity: these two must produce different additional data.
// The key check is held equal (all zero) here so only the length prefixes can tell the two apart; in
// real files the key check differs between contexts anyway.
const zero = new Uint8Array(4);
const ambig = (appId, project) => {
  const deviceId = "0123456789abcdef";
  return { appId, project, deviceId, keyCheckHex: hex(zero), additionalDataHex: hex(f.additionalData({ appId, project, deviceId, keyCheck: zero })) };
};
const ambiguity = {
  note: "Length prefixes keep (appId, project) pairs apart; these two contexts must not collide.",
  a: ambig("ab", "c"),
  b: ambig("a", "bc"),
};

writeFileSync("test-vectors/v2.json", JSON.stringify({
  format: "local-first-repo-sync file format, version 2",
  secret,
  hkdfSalt: f.HKDF_SALT,
  keyLabel: f.KEY_LABEL,
  keyCheckLabel: f.KEY_CHECK_LABEL,
  positive, negative, ambiguity,
}, null, 2) + "\n");

console.log("wrote test-vectors/v2.json");
