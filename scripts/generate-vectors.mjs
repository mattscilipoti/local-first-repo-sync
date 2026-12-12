// Regenerates test-vectors/*.json. Deterministic: fixed secret, fixed IVs, so the output
// only changes when the format does. Run: node scripts/generate-vectors.mjs
// A changed vector file is a wire-format change and needs a new format version.
import { writeFileSync } from "node:fs";
import * as f from "../reference/format.mjs";

const hex = (b) => Buffer.from(b).toString("hex");
const unhex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const text = new TextEncoder();

const secret = "AAECAwQFBgcICQoLDA0ODw"; // the bytes 00..0f, base64url
const iv = (start) => Uint8Array.from({ length: 12 }, (_, i) => start + i);
const binary = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff);

const cases = [
  { name: "project-and-app", appId: "triplog", project: "triplog", deviceId: "0123456789abcdef", plaintext: text.encode("hello, triplog"), iv: iv(0x00) },
  { name: "empty-project-legacy-layout", appId: "squirrel-tracks", project: "", deviceId: "fedcba9876543210", plaintext: binary, iv: iv(0x10) },
  { name: "nested-project", appId: "picr", project: "deliverd/picr", deviceId: "00000000000000ff", plaintext: text.encode('{"rows":[],"tombstones":[]}'), iv: iv(0x20) },
  { name: "empty-state", appId: "triplog", project: "triplog", deviceId: "0123456789abcdef", plaintext: new Uint8Array(0), iv: iv(0x30) },
];

const positive = [];
for (const c of cases) {
  const file = await f.seal({ secret, ...c });
  positive.push({
    name: c.name,
    appId: c.appId,
    project: c.project,
    deviceId: c.deviceId,
    ivHex: hex(c.iv),
    plaintextHex: hex(c.plaintext),
    keyHex: hex(await f.deriveKey(secret, c)),
    keyInfoHex: hex(f.keyInfo(c)),
    additionalDataHex: hex(f.additionalData(c)),
    fileHex: hex(file),
    path: `${c.project ? c.project + "/" : ""}devices/${c.deviceId}.bin`,
  });
}

// Negative cases are built from the first positive file.
const base = positive[0];
const baseFile = unhex(base.fileHex);
const flip = (file, at) => { const o = Uint8Array.from(file); o[at] ^= 1; return o; };
const ctx = { appId: base.appId, project: base.project, deviceId: base.deviceId };
const negative = [
  { name: "wrong-secret", secret: "AAECAwQFBgcICQoLDA0ODg", ...ctx, fileHex: base.fileHex, expect: "undecryptable" },
  { name: "wrong-project (file moved to another project)", secret, ...ctx, project: "other", fileHex: base.fileHex, expect: "undecryptable" },
  { name: "wrong-app", secret, ...ctx, appId: "picr", fileHex: base.fileHex, expect: "undecryptable" },
  { name: "wrong-device (file swapped between devices)", secret, ...ctx, deviceId: "fedcba9876543210", fileHex: base.fileHex, expect: "undecryptable" },
  { name: "flipped-ciphertext-bit", secret, ...ctx, fileHex: hex(flip(baseFile, 20)), expect: "undecryptable" },
  { name: "flipped-iv-bit", secret, ...ctx, fileHex: hex(flip(baseFile, 3)), expect: "undecryptable" },
  { name: "flipped-tag-bit", secret, ...ctx, fileHex: hex(flip(baseFile, baseFile.length - 1)), expect: "undecryptable" },
  { name: "truncated-below-minimum", secret, ...ctx, fileHex: hex(baseFile.slice(0, 28)), expect: "malformed" },
  { name: "empty-file", secret, ...ctx, fileHex: "", expect: "malformed" },
  { name: "version-0", secret, ...ctx, fileHex: hex(Uint8Array.from(baseFile, (b, i) => (i === 0 ? 0 : b))), expect: "malformed" },
  { name: "version-3-is-newer", secret, ...ctx, fileHex: hex(Uint8Array.from(baseFile, (b, i) => (i === 0 ? 3 : b))), expect: "newer" },
  { name: "version-255-is-newer", secret, ...ctx, fileHex: hex(Uint8Array.from(baseFile, (b, i) => (i === 0 ? 255 : b))), expect: "newer" },
  { name: "version-byte-changed-to-1-is-legacy", secret, ...ctx, fileHex: hex(Uint8Array.from(baseFile, (b, i) => (i === 0 ? 1 : b))), expect: "legacy" },
];

// Context-encoding ambiguity: these two must produce different additional data.
const ambiguity = {
  note: "Length prefixes keep (appId, project) pairs apart; these two contexts must not collide.",
  a: { appId: "ab", project: "c", deviceId: "0123456789abcdef", additionalDataHex: hex(f.additionalData({ appId: "ab", project: "c", deviceId: "0123456789abcdef" })) },
  b: { appId: "a", project: "bc", deviceId: "0123456789abcdef", additionalDataHex: hex(f.additionalData({ appId: "a", project: "bc", deviceId: "0123456789abcdef" })) },
};

writeFileSync("test-vectors/v2.json", JSON.stringify({
  format: "local-first-repo-sync file format, version 2",
  secret,
  hkdfSalt: f.HKDF_SALT,
  keyLabel: f.KEY_LABEL,
  positive, negative, ambiguity,
}, null, 2) + "\n");

// Legacy v1 (Squirrel Tracks): PBKDF2, no additional data. Read-only in new code.
const v1 = { saltLabel: "squirrel-tracks-github-sync-v1", plaintext: text.encode("legacy state"), iv: iv(0x40) };
const v1file = await f.sealLegacyV1({ secret, ...v1 });
writeFileSync("test-vectors/v1-legacy.json", JSON.stringify({
  format: "legacy version 1 (Squirrel Tracks); readers only",
  secret, saltLabel: v1.saltLabel, iterations: 200000,
  plaintextHex: hex(v1.plaintext), fileHex: hex(v1file),
}, null, 2) + "\n");
console.log("wrote test-vectors/v2.json and v1-legacy.json");
