/**
 * Recovery - the record that lets you get your data back if every browser is lost.
 *
 * The synced files in the repository are encrypted with a key derived from a secret that
 * lives only on your devices and in sync links. If all devices are lost, the repository is
 * unreadable without that secret, so the app asks you to save a recovery record somewhere
 * safe (a password manager is ideal) and to prove you can read it back.
 *
 * The record holds the secret. Never log it, send it anywhere, or put it in the shared
 * document. Only non-secret status (when it was verified or snoozed) is kept in storage.
 */
class Recovery {
  static SCHEMA = "local-first-recovery/1";
  static STATUS_KEY = "ettRecoveryStatus";
  static REMIND_DAYS = 90;
  static SNOOZE_DAYS = 7;
  static CHALLENGE_SIZE = 4;

  /** The record for the current settings ({ repo, secret }). */
  static build(settings, { appUrl = "", now = new Date() } = {}) {
    return {
      schema: Recovery.SCHEMA,
      app: "squirrel-tracks",
      appUrl,
      repo: settings.repo,
      folder: settings.project ? `${settings.project}/devices` : "devices",
      secret: settings.secret,
      format: {
        version: 1,
        kdf: "PBKDF2-SHA256",
        iterations: 200000,
        saltLabel: "squirrel-tracks-github-sync-v1",
        cipher: "AES-GCM",
      },
      createdAt: now.toISOString(),
    };
  }

  /** "devices" or "<project>/devices", with no "." or ".." parts. */
  static validFolder(folder) {
    return (
      typeof folder === "string" &&
      folder.length <= 120 &&
      /^([A-Za-z0-9_.-]+\/)*devices$/.test(folder) &&
      !folder.split("/").some((part) => /^\.+$/.test(part))
    );
  }

  static toJSON(record) {
    return JSON.stringify(record, null, 2);
  }

  /** A readable version for printing or a password manager note. */
  static toText(record) {
    return [
      "Squirrel Tracks recovery record",
      "Keep this private: anyone with it and access to the repository can read your data.",
      "",
      `App:          ${record.appUrl || record.app}`,
      `Repository:   ${record.repo}`,
      `Folder:       ${record.folder}`,
      `Secret:       ${record.secret}`,
      `Encryption:   ${record.format.cipher}, key from ${record.format.kdf}, ${record.format.iterations} iterations, salt "${record.format.saltLabel}", file format ${record.format.version}`,
      `Created:      ${record.createdAt}`,
      "",
      "To restore: make a new access token (Contents: Read and write on that repository),",
      "open the app, choose Advanced → Sync with GitHub → Restore from recovery record.",
    ].join("\n");
  }

  /** Parse and validate a record (JSON text or object). Throws a plain-language Error. */
  static parse(input) {
    let record = input;
    if (typeof input === "string") {
      try {
        record = JSON.parse(input);
      } catch {
        record = Recovery.parseText(input);
        if (!record)
          throw new Error(
            "That is not a recovery record. Use the downloaded .json file, or the text from Copy as text.",
          );
      }
    }
    if (!record || record.schema !== Recovery.SCHEMA)
      throw new Error(
        "That is not a recovery record, or it is from a newer app version.",
      );
    if (typeof GitHubSync !== "undefined" && !GitHubSync.validRepo(record.repo))
      throw new Error("The recovery record has no valid repository.");
    if (!/^[A-Za-z0-9_-]{16,}$/.test(record.secret || ""))
      throw new Error("The recovery record has no valid secret.");
    if (!Recovery.validFolder(record.folder))
      throw new Error("The recovery record names a folder this app version cannot use.");
    if (record.format?.version !== 1)
      throw new Error("The recovery record uses a file format this app cannot read.");
    return record;
  }

  /** Read the layout written by toText(); null when it does not look like one. */
  static parseText(text) {
    const field = (label) =>
      new RegExp(`^\\s*${label}:\\s*(.+?)\\s*$`, "mi").exec(text)?.[1];
    const repo = field("Repository");
    const secret = field("Secret");
    if (!repo || !secret) return null;
    const encryption = field("Encryption") || "";
    return {
      schema: Recovery.SCHEMA,
      app: "squirrel-tracks",
      appUrl: field("App") || "",
      repo,
      folder: field("Folder") || "devices",
      secret,
      format: {
        version: Number(/file format (\d+)/.exec(encryption)?.[1] || 1),
        kdf: "PBKDF2-SHA256",
        iterations: Number(/(\d+) iterations/.exec(encryption)?.[1] || 200000),
        saltLabel:
          /salt "([^"]+)"/.exec(encryption)?.[1] || "squirrel-tracks-github-sync-v1",
        cipher: "AES-GCM",
      },
      createdAt: field("Created") || "",
    };
  }

  /**
   * A challenge asks for a few characters of the secret at random positions, so the user
   * proves they can read the saved copy without the app displaying the whole secret again.
   * Returns 1-based positions, ascending.
   */
  static challenge(secret, randomInt) {
    const positions = new Set();
    while (positions.size < Math.min(Recovery.CHALLENGE_SIZE, secret.length))
      positions.add(randomInt(secret.length) + 1);
    return [...positions].sort((a, b) => a - b);
  }

  static checkAnswer(secret, positions, answer) {
    const given = String(answer || "").replace(/\s+/g, "");
    return (
      given.length === positions.length &&
      positions.every((position, i) => secret[position - 1] === given[i])
    );
  }

  // ── Backup files ─────────────────────────────────────────────────────────
  // A backup is a magic line, one line of JSON metadata, then the raw Yjs state. Older
  // backups are the raw state alone and are still accepted.
  static BACKUP_MAGIC = "ETTBACKUP1\n";

  static wrapBackup(
    state,
    { app = "squirrel-tracks", now = new Date(), version = "" } = {},
  ) {
    const header = new TextEncoder().encode(
      `${Recovery.BACKUP_MAGIC}${JSON.stringify({ app, createdAt: now.toISOString(), appVersion: version })}\n`,
    );
    const out = new Uint8Array(header.length + state.length);
    out.set(header, 0);
    out.set(state, header.length);
    return out;
  }

  /** { meta, state }; meta is null for an older, bare backup. */
  static unwrapBackup(bytes) {
    const magic = new TextEncoder().encode(Recovery.BACKUP_MAGIC);
    if (!magic.every((byte, i) => bytes[i] === byte)) return { meta: null, state: bytes };
    const end = bytes.indexOf(0x0a, magic.length);
    if (end < 0) throw new Error("That backup file is damaged.");
    let meta;
    try {
      meta = JSON.parse(new TextDecoder().decode(bytes.slice(magic.length, end)));
    } catch {
      throw new Error("That backup file is damaged.");
    }
    return { meta, state: bytes.slice(end + 1) };
  }

  // Non-secret status: { verifiedAt, snoozedUntil } as ISO strings.
  static status(storage) {
    try {
      return JSON.parse(storage.getItem(Recovery.STATUS_KEY)) || {};
    } catch {
      return {};
    }
  }

  static saveStatus(storage, status) {
    storage.setItem(Recovery.STATUS_KEY, JSON.stringify(status));
  }

  static markVerified(storage, now = new Date()) {
    Recovery.saveStatus(storage, { verifiedAt: now.toISOString() });
  }

  static snooze(storage, now = new Date()) {
    const until = new Date(now.getTime() + Recovery.SNOOZE_DAYS * 86400000);
    Recovery.saveStatus(storage, {
      ...Recovery.status(storage),
      snoozedUntil: until.toISOString(),
    });
  }

  /** Should the app remind the user? Never verified, or not for REMIND_DAYS, unless snoozed. */
  static due(storage, now = new Date()) {
    const status = Recovery.status(storage);
    // An unparseable date counts as missing, so a damaged status can't switch reminders off.
    const parse = (value) => {
      const time = value ? new Date(value).getTime() : NaN;
      return Number.isNaN(time) ? null : time;
    };
    const snoozedUntil = parse(status.snoozedUntil);
    if (snoozedUntil !== null && snoozedUntil > now.getTime()) return false;
    const verifiedAt = parse(status.verifiedAt);
    if (verifiedAt === null) return true;
    return now.getTime() - verifiedAt > Recovery.REMIND_DAYS * 86400000;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = Recovery;
}
