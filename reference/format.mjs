// Reference implementation of the snapshot file format (SPEC.md §4-§6).
// It exists to generate and check the test vectors, and to be read next to the spec.
// It is deliberately small and has no dependencies beyond Node's built-in Web Crypto.
// Why it is separate from any app: every implementation (JavaScript, Go, Kotlin) must agree
// with the vectors, so the vectors, not this file, are the authority.

const subtle = globalThis.crypto.subtle;
const text = new TextEncoder();

export const VERSION = 2;
export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const MIN_FILE_BYTES = 1 + IV_BYTES + TAG_BYTES; // an empty state is still 29 bytes
export const HKDF_SALT = "local-first-repo-sync/v2";
export const KEY_LABEL = "local-first-repo-sync/v2/aes-256-gcm";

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

/** AES-GCM additional data: binds a file to its version, app, project and device. */
export function additionalData({ appId, project, deviceId }) {
  return join(new Uint8Array([VERSION]), field(appId), field(project), field(deviceId));
}

export async function deriveKey(secret, { appId, project }) {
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

async function aesKey(bytes, usage) {
  return subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

/** file = [version 2][12-byte IV][ciphertext || 16-byte tag] */
export async function seal({ secret, appId, project, deviceId, plaintext, iv }) {
  checkContext({ appId, project, deviceId });
  if (iv.length !== IV_BYTES) throw new Error("iv must be 12 bytes");
  const key = await aesKey(await deriveKey(secret, { appId, project }), "encrypt");
  const sealed = new Uint8Array(
    await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: additionalData({ appId, project, deviceId }), tagLength: 128 },
      key,
      plaintext,
    ),
  );
  return join(new Uint8Array([VERSION]), iv, sealed);
}

/**
 * Returns { outcome: "ok", plaintext } or { outcome } where outcome is
 *   "malformed"      too short, or version 0: not a sync file
 *   "newer"          version above 2: written by a newer app; never read, never overwritten
 *   "legacy"         version 1: read it with the legacy rules (SPEC.md §9)
 *   "undecryptable"  authentication failed: wrong secret, app, project or device, or damage
 */
export async function open({ secret, appId, project, deviceId, file }) {
  checkContext({ appId, project, deviceId });
  if (file.length < 1 || file[0] === 0) return { outcome: "malformed" };
  if (file[0] > VERSION) return { outcome: "newer" };
  if (file[0] === 1) return { outcome: "legacy" };
  if (file.length < MIN_FILE_BYTES) return { outcome: "malformed" };
  try {
    const key = await aesKey(await deriveKey(secret, { appId, project }), "decrypt");
    const plaintext = new Uint8Array(
      await subtle.decrypt(
        {
          name: "AES-GCM",
          iv: file.slice(1, 1 + IV_BYTES),
          additionalData: additionalData({ appId, project, deviceId }),
          tagLength: 128,
        },
        key,
        file.slice(1 + IV_BYTES),
      ),
    );
    return { outcome: "ok", plaintext };
  } catch {
    return { outcome: "undecryptable" };
  }
}

// Legacy version 1, read-only (SPEC.md §9). The salt label belongs to the app that wrote
// the files; the only v1 writer so far is Squirrel Tracks.
export async function openLegacyV1({ secret, saltLabel, file }) {
  if (file.length < MIN_FILE_BYTES || file[0] !== 1) return { outcome: "malformed" };
  try {
    const material = await subtle.importKey("raw", text.encode(secret), "PBKDF2", false, ["deriveKey"]);
    const key = await subtle.deriveKey(
      { name: "PBKDF2", salt: text.encode(saltLabel), iterations: 200000, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = new Uint8Array(
      await subtle.decrypt({ name: "AES-GCM", iv: file.slice(1, 13) }, key, file.slice(13)),
    );
    return { outcome: "ok", plaintext };
  } catch {
    return { outcome: "undecryptable" };
  }
}

export async function sealLegacyV1({ secret, saltLabel, plaintext, iv }) {
  const material = await subtle.importKey("raw", text.encode(secret), "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    { name: "PBKDF2", salt: text.encode(saltLabel), iterations: 200000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
  return join(new Uint8Array([1]), iv, sealed);
}
