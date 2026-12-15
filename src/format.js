// The snapshot file format (SPEC.md §4-§5) as the package uses it.
// It repeats reference/format.mjs on purpose, adding only an injectable `subtle`: the reference proves
// the spec can be implemented on its own, this file is what ships, and test/vectors.test.mjs holds
// both to the same vectors. If they ever differ, the vectors decide which one is wrong.
// Callers may pass `subtle` (Web Crypto) in any call; it defaults to the host's.

const defaultSubtle = () => globalThis.crypto.subtle;
const text = new TextEncoder();

export const VERSION = 2;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const KEY_CHECK_BYTES = 4;
export const COUNTER_BYTES = 8;
// header (version, key check, IV) + counter + tag: an empty state is still 41 bytes
export const MIN_FILE_BYTES = 1 + KEY_CHECK_BYTES + IV_BYTES + COUNTER_BYTES + TAG_BYTES;
// The counter is an unsigned 64-bit value on the wire, but JavaScript numbers are exact only to 2^53-1,
// so every implementation limits itself to that, to stay interchangeable.
export const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
export const HKDF_SALT = "local-first-repo-sync/v2";
export const KEY_LABEL = "local-first-repo-sync/v2/aes-256-gcm";
export const KEY_CHECK_LABEL = "local-first-repo-sync/v2/key-check";

export const APP_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROJECT = /^$|^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
export const DEVICE_ID = /^[0-9a-f]{16}$/;
export const SECRET = /^[A-Za-z0-9_-]{22}$/;

// A length-prefixed field: 4-byte big-endian length, then the UTF-8 bytes. Without the
// length, ("ab","c") and ("a","bc") would encode alike.
function field(value) {
  const bytes = text.encode(value);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function checkContext({ appId, project, deviceId }) {
  if (!APP_ID.test(appId)) throw new Error("invalid appId");
  if (!PROJECT.test(project) || project.length > 100 || project.split("/").some((s) => s === "." || s === ".."))
    throw new Error("invalid project");
  if (!DEVICE_ID.test(deviceId)) throw new Error("invalid deviceId");
}

/** HKDF info: the key is specific to the app and project, not only to the secret. */
export function keyInfo({ appId, project }) {
  return join(text.encode(KEY_LABEL), new Uint8Array([0]), field(appId), field(project));
}

/** HKDF info for the key check: its own label, so it can never equal the encryption key's output. */
export function keyCheckInfo({ appId, project }) {
  return join(text.encode(KEY_CHECK_LABEL), new Uint8Array([0]), field(appId), field(project));
}

/** AES-GCM additional data: binds a file to its version, key check, app, project and device. */
export function additionalData({ appId, project, deviceId, keyCheck }) {
  return join(new Uint8Array([VERSION]), keyCheck, field(appId), field(project), field(deviceId));
}

export async function deriveKey(secret, { appId, project, subtle = defaultSubtle() }) {
  if (!SECRET.test(secret)) throw new Error("invalid secret");
  const material = await subtle.importKey("raw", text.encode(secret), "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: text.encode(HKDF_SALT), info: keyInfo({ appId, project }) },
    material,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * 4 bytes that tell "wrong secret, app or project" (key check differs) from "damaged or swapped file"
 * (key check matches, authentication fails). It is stored in the clear, so it must not be usable to
 * guess the secret: that holds because the secret is generated with 128 bits of entropy (SPEC.md R2).
 */
export async function deriveKeyCheck(secret, { appId, project, subtle = defaultSubtle() }) {
  if (!SECRET.test(secret)) throw new Error("invalid secret");
  const material = await subtle.importKey("raw", text.encode(secret), "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: text.encode(HKDF_SALT), info: keyCheckInfo({ appId, project }) },
    material,
    KEY_CHECK_BYTES * 8,
  );
  return new Uint8Array(bits);
}

function encodeCounter(counter) {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error("counter must be an integer from 0 to 2^53-1");
  const out = new Uint8Array(COUNTER_BYTES);
  new DataView(out.buffer).setBigUint64(0, BigInt(counter));
  return out;
}

async function aesKey(subtle, bytes, usage) {
  return subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

/**
 * file = [version 2][4-byte key check][12-byte IV][ciphertext || 16-byte tag]
 * The encrypted payload is [8-byte big-endian counter][the app's state]. The counter is per device and only
 * grows (SPEC.md R11); sealing it with the state lets a reader notice an old file being put back (R12).
 */
export async function seal({ secret, appId, project, deviceId, counter, plaintext, iv, subtle = defaultSubtle() }) {
  checkContext({ appId, project, deviceId });
  if (iv.length !== IV_BYTES) throw new Error("iv must be 12 bytes");
  const keyCheck = await deriveKeyCheck(secret, { appId, project, subtle });
  const key = await aesKey(subtle, await deriveKey(secret, { appId, project, subtle }), "encrypt");
  const sealed = new Uint8Array(
    await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: additionalData({ appId, project, deviceId, keyCheck }), tagLength: 128 },
      key,
      join(encodeCounter(counter), plaintext),
    ),
  );
  return join(new Uint8Array([VERSION]), keyCheck, iv, sealed);
}

/**
 * Returns { outcome: "ok", counter, plaintext } or { outcome } where outcome is
 *   "malformed"  too short, version 0 or 1, or an impossible counter: not a v2 sync file
 *   "newer"      version above 2: written by a newer app; never read, never overwritten
 *   "wrong-key"  the key check differs: wrong secret, app or project
 *   "damaged"    key check matches but authentication failed: damage, or a file moved to another device
 */
export async function open({ secret, appId, project, deviceId, file, subtle = defaultSubtle() }) {
  checkContext({ appId, project, deviceId });
  if (file.length < 1 || file[0] === 0 || file[0] === 1) return { outcome: "malformed" };
  if (file[0] > VERSION) return { outcome: "newer" };
  if (file.length < MIN_FILE_BYTES) return { outcome: "malformed" };
  const keyCheck = file.slice(1, 1 + KEY_CHECK_BYTES);
  const expected = await deriveKeyCheck(secret, { appId, project, subtle });
  if (!keyCheck.every((b, i) => b === expected[i])) return { outcome: "wrong-key" };
  const ivAt = 1 + KEY_CHECK_BYTES;
  let payload;
  try {
    const key = await aesKey(subtle, await deriveKey(secret, { appId, project, subtle }), "decrypt");
    payload = new Uint8Array(
      await subtle.decrypt(
        {
          name: "AES-GCM",
          iv: file.slice(ivAt, ivAt + IV_BYTES),
          additionalData: additionalData({ appId, project, deviceId, keyCheck }),
          tagLength: 128,
        },
        key,
        file.slice(ivAt + IV_BYTES),
      ),
    );
  } catch {
    return { outcome: "damaged" };
  }
  const big = new DataView(payload.buffer).getBigUint64(0);
  if (big > BigInt(MAX_COUNTER)) return { outcome: "malformed" };
  return { outcome: "ok", counter: Number(big), plaintext: payload.slice(COUNTER_BYTES) };
}
