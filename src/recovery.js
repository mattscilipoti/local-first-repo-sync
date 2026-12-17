/**
 * Recovery: the record that gets your data back if every device is lost (SPEC.md §8), the retrieval
 * check, the reminder and the plaintext backup wrapper.
 *
 * The synced files are encrypted with a key derived from a secret that lives only on your devices and
 * in sync links. If all devices are lost, the repository is unreadable without that secret, so an app
 * asks you to save a recovery record somewhere safe (a password manager is ideal) and to prove you can
 * read it back.
 *
 * The record holds the secret. Never log it, send it anywhere, or put it in the synced document. Only
 * non-secret status (when it was verified or snoozed) is kept in storage.
 *
 * Ported from Squirrel Tracks' recovery.js (commit 3301357) and changed to the `/2` record.
 */
import { HKDF_SALT, IV_BYTES, KEY_CHECK_BYTES, TAG_BYTES } from "./format.js";
import { validAppId, validProject, validRepo, validSecret } from "./names.js";

export const RECOVERY_RECORD_SCHEMA = "local-first-recovery/2";

// What each known format version means. R10: every parameter comes from the version, never from the
// record's own `format` fields, which are descriptive only.
const FORMATS = {
  2: {
    version: 2,
    kdf: "HKDF-SHA256",
    salt: HKDF_SALT,
    cipher: "AES-256-GCM",
    ivBytes: IV_BYTES,
    tagBytes: TAG_BYTES,
    keyCheckBytes: KEY_CHECK_BYTES,
  },
};

const ROOT_LABEL = "(repository root)"; // how toText() shows an empty project; never a valid project name

/** The record for the current settings ({ repo, project, secret }). */
export function buildRecoveryRecord(settings, { appId, appUrl = "", now = new Date() } = {}) {
  if (!validAppId(appId)) throw new Error("buildRecoveryRecord needs the app's appId.");
  return {
    schema: RECOVERY_RECORD_SCHEMA,
    app: appId,
    appUrl,
    host: "github",
    repo: settings.repo,
    project: settings.project ?? "",
    secret: settings.secret,
    keyGeneration: 1, // reserved for rotation, which format v2 does not define
    format: { ...FORMATS[2] },
    createdAt: now.toISOString(),
  };
}

export function recoveryRecordToJSON(record) {
  return JSON.stringify(record, null, 2);
}

/** A readable version for printing or a password manager note. parseRecoveryRecord() reads it back. */
export function recoveryRecordToText(record) {
  const f = FORMATS[record.format?.version] ?? record.format ?? {};
  return [
    `Recovery record for ${record.app}`,
    "Keep this private: anyone with it and access to the repository can read your data.",
    "",
    `App:          ${record.app}`,
    `App URL:      ${record.appUrl || ""}`,
    `Host:         ${record.host || "github"}`,
    `Repository:   ${record.repo}`,
    `Project:      ${record.project || ROOT_LABEL}`,
    `Secret:       ${record.secret}`,
    `Format:       ${f.version} (${f.kdf}, ${f.cipher})`,
    `Key version:  ${record.keyGeneration ?? 1}`,
    `Created:      ${record.createdAt}`,
    "",
    "To restore: make a new access token (Contents: Read and write on that repository),",
    "open the app and choose to restore from a recovery record.",
  ].join("\n");
}

/**
 * An Error carrying its SPEC.md §12 code: "record-unsupported" when the record's schema or format version is
 * one this app does not know (R9), "record-invalid" for anything else wrong with it (R10 included).
 */
function refuse(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Parse and validate a record (JSON text, the text of recoveryRecordToText(), or an object). Throws a plain-language Error. */
export function parseRecoveryRecord(input) {
  let record = input;
  if (typeof input === "string") {
    try {
      record = JSON.parse(input);
    } catch {
      record = parseRecoveryRecordText(input);
      if (!record)
        throw refuse("record-unsupported", "That is not a recovery record. Use the downloaded .json file, or the text from Copy as text.");
    }
  }
  // R9: refuse a schema or format version we do not know.
  if (!record || record.schema !== RECOVERY_RECORD_SCHEMA)
    throw refuse("record-unsupported", "That is not a recovery record, or it is from a newer app version.");
  const expected = FORMATS[record.format?.version];
  if (!expected) throw refuse("record-unsupported", "The recovery record uses a file format this app cannot read.");
  // R10: a record whose descriptive fields contradict its version is refused, so a tampered record
  // cannot look like it redirects key derivation.
  for (const [field, value] of Object.entries(record.format))
    if (field in expected && value !== expected[field])
      throw refuse("record-invalid", `The recovery record's format does not match its version (${field}).`);
  if (!validAppId(record.app)) throw refuse("record-invalid", "The recovery record does not name a valid app.");
  if ((record.host ?? "github") !== "github") throw refuse("record-invalid", "The recovery record is for a host this app cannot use.");
  if (!validRepo(record.repo)) throw refuse("record-invalid", "The recovery record has no valid repository.");
  if (!validProject(record.project)) throw refuse("record-invalid", "The recovery record names a project folder this app cannot use.");
  if (!validSecret(record.secret)) throw refuse("record-invalid", "The recovery record has no valid secret.");
  if ((record.keyGeneration ?? 1) !== 1) throw refuse("record-invalid", "The recovery record uses a key version this app cannot read.");
  return record;
}

/** Read the layout written by recoveryRecordToText(); null when it does not look like one. */
// Not exported: parseRecoveryRecord() accepts this text too.
function parseRecoveryRecordText(text) {
  // [ \t] rather than \s, so an empty value never swallows the next line.
  const field = (label) => new RegExp(`^[ \\t]*${label}:[ \\t]*(.*?)[ \\t]*$`, "mi").exec(text)?.[1];
  const repo = field("Repository");
  const secret = field("Secret");
  if (!repo || !secret) return null;
  const version = Number(/^\d+/.exec(field("Format") || "")?.[0]);
  const project = field("Project") ?? "";
  return {
    schema: RECOVERY_RECORD_SCHEMA,
    app: field("App") || "",
    appUrl: field("App URL") || "",
    host: field("Host") || "github",
    repo,
    project: project === ROOT_LABEL ? "" : project,
    secret,
    keyGeneration: Number(field("Key version") || 1),
    format: FORMATS[version] ? { ...FORMATS[version] } : { version },
    createdAt: field("Created") || "",
  };
}

// ── Retrieval check ─────────────────────────────────────────────────────────

export const CHALLENGE_SIZE = 4;

/**
 * A challenge asks for a few characters of the secret at random positions, so the user proves they can
 * read the saved copy without the app displaying the whole secret again. Returns 1-based positions,
 * ascending. randomInt(n) returns an integer from 0 to n-1.
 */
export function pickChallengePositions(secret, randomInt) {
  const positions = new Set();
  while (positions.size < Math.min(CHALLENGE_SIZE, secret.length)) positions.add(randomInt(secret.length) + 1);
  return [...positions].sort((a, b) => a - b);
}

export function checkChallengeAnswer(secret, positions, answer) {
  const given = String(answer || "").replace(/\s+/g, "");
  return given.length === positions.length && positions.every((position, i) => secret[position - 1] === given[i]);
}

// ── Backup files ────────────────────────────────────────────────────────────
// A backup is a header line, one line of JSON metadata, then the app's raw state. A bare state with no
// header line is accepted too. An app whose older exports used another header line passes it in `headers`.

export const BACKUP_HEADER = "local-first-backup/1\n";

export function wrapBackup(state, { app, now = new Date(), version = "" } = {}) {
  const header = new TextEncoder().encode(
    `${BACKUP_HEADER}${JSON.stringify({ app, createdAt: now.toISOString(), appVersion: version })}\n`,
  );
  const out = new Uint8Array(header.length + state.length);
  out.set(header, 0);
  out.set(state, header.length);
  return out;
}

/** { meta, state }; meta is null for a bare backup. */
export function unwrapBackup(bytes, { headers = [BACKUP_HEADER] } = {}) {
  for (const headerText of headers) {
    const header = new TextEncoder().encode(headerText);
    if (!header.every((byte, i) => bytes[i] === byte)) continue;
    const end = bytes.indexOf(0x0a, header.length);
    if (end < 0) throw new Error("That backup file is damaged.");
    let meta;
    try {
      meta = JSON.parse(new TextDecoder().decode(bytes.slice(header.length, end)));
    } catch {
      throw new Error("That backup file is damaged.");
    }
    return { meta, state: bytes.slice(end + 1) };
  }
  return { meta: null, state: bytes };
}

// ── Reminder ────────────────────────────────────────────────────────────────

/** When to ask the user to confirm they can still read their record. Stores only dates, never the secret. */
export class RecoveryReminder {
  static REMIND_DAYS = 90;
  static SNOOZE_DAYS = 7;

  constructor({ storage, appId }) {
    if (!validAppId(appId)) throw new Error("RecoveryReminder needs the app's appId.");
    this.storage = storage;
    this.key = `${appId}:recovery-reminder`;
  }

  /** { verifiedAt, snoozedUntil } as ISO strings. */
  status() {
    try {
      return JSON.parse(this.storage.getItem(this.key)) || {};
    } catch {
      return {};
    }
  }

  save(status) {
    this.storage.setItem(this.key, JSON.stringify(status));
  }

  markVerified(now = new Date()) {
    this.save({ verifiedAt: now.toISOString() });
  }

  snooze(now = new Date()) {
    const until = new Date(now.getTime() + RecoveryReminder.SNOOZE_DAYS * 86400000);
    this.save({ ...this.status(), snoozedUntil: until.toISOString() });
  }

  /** Should the app remind the user? Never verified, or not for REMIND_DAYS, unless snoozed. */
  due(now = new Date()) {
    const status = this.status();
    // An unparseable date counts as missing, so a damaged status can't switch reminders off.
    const parse = (value) => {
      const time = value ? new Date(value).getTime() : NaN;
      return Number.isNaN(time) ? null : time;
    };
    const snoozedUntil = parse(status.snoozedUntil);
    if (snoozedUntil !== null && snoozedUntil > now.getTime()) return false;
    const verifiedAt = parse(status.verifiedAt);
    if (verifiedAt === null) return true;
    return now.getTime() - verifiedAt > RecoveryReminder.REMIND_DAYS * 86400000;
  }
}
