/**
 * RepoSync: syncs a Yjs document through a private GitHub repository (SPEC.md).
 *
 * Each device owns one file, `<project>/devices/<deviceId>.bin`, holding the device's full state
 * encrypted in format v2 (src/format.js). A device only ever writes its own file (R1), so devices
 * never overwrite each other; each one reads the others' files and merges them with Yjs. Devices do
 * not need to be open at the same time, and GitHub only ever sees ciphertext.
 *
 * Ported from Squirrel Tracks' GitHubSync (commit 3301357) and changed to format v2: HKDF key per
 * (appId, project), authenticated context, key check, rollback counter, `repo=` links and `/2`
 * recovery records. The old folder migration is gone (v2 starts fresh; see docs/extraction-plan.md).
 *
 * Everything the browser provides is injected (Yjs, fetch, storage, crypto, visibility and online
 * hooks), so it runs in Node tests and in any app without touching globals.
 *
 * The GitHub calls are still inline here; step 3 of the extraction plan moves them into a transport.
 */
import * as format from "./format.js";
import { MESSAGES } from "./messages.js";
import { DEVICE_FILE, devicesDir, validAppId, validProject, validRepo, validSecret, validToken } from "./names.js";
import { parseRecord, RECORD_SCHEMA } from "./recovery.js";

export class RepoSyncError extends Error {
  /** code: a stable key from messages.js; kind: "api" | "network" | "input"; status: the HTTP status, or 0. */
  constructor(code, message, { status = 0, kind = "api" } = {}) {
    super(message);
    this.name = "RepoSyncError";
    this.code = code;
    this.status = status;
    this.kind = kind;
  }
}

// The read outcomes (SPEC.md §5) that make a file unusable but are not "newer".
const UNREADABLE = new Set(["wrong-key", "damaged", "malformed"]);

export class RepoSync {
  static PUSH_DELAY_MS = 10000;
  static POLL_MS = 60000;
  static Error = RepoSyncError;

  constructor({
    appId,
    project,
    Y,
    doc,
    storage,
    fetch,
    randomBytes,
    subtle,
    autoSchedule = true,
    now = () => new Date(),
    isHidden = () => false,
    onWake = null,
    messages = {},
    origin = "repo-sync",
  } = {}) {
    // appId is part of the key and the authenticated data (SPEC.md §2), so a missing or wrong one would
    // make every file unreadable. Refuse at construction rather than at the first sync.
    if (!validAppId(appId)) throw new Error('RepoSync needs an appId such as "my-app" (SPEC.md §2).');
    this.appId = appId;
    this.defaultProject = project ?? appId; // SPEC.md §2: an app SHOULD default project to its appId
    if (!validProject(this.defaultProject)) throw new Error(`"${this.defaultProject}" is not a valid project.`);
    // Storage keys are namespaced by appId, so two apps on one origin never share settings.
    this.keys = {
      settings: `${appId}:sync`,
      deviceId: `${appId}:device-id`,
      counters: `${appId}:counters`,
    };
    this.Y = Y;
    this.doc = doc;
    this.storage = storage;
    this.fetch = fetch || ((...args) => globalThis.fetch(...args));
    this.randomBytes = randomBytes || ((count) => globalThis.crypto.getRandomValues(new Uint8Array(count)));
    this.subtle = subtle || globalThis.crypto?.subtle;
    this.autoSchedule = autoSchedule;
    this.now = now;
    this.isHidden = isHidden;
    this.onWake = onWake;
    this.messages = { ...MESSAGES, ...messages };
    this.origin = origin; // marks merges from the repository, so they are not pushed back (R8)
    this.listeners = [];
    this.running = false;
    this.busy = false;
    this.again = false;
    this.dirty = false;
    this.changeCount = 0;
    this.etag = null;
    this.ownSha = null;
    this.known = new Map(); // file name -> sha already merged (or written by us)
    this.unreadable = new Map(); // file name -> "wrong-key" | "damaged" | "malformed"
    this.newer = new Set(); // files written by a newer format version
    this.skipped = new Map(); // file name -> { sha, kind }: unusable files not to refetch
    this.rollbacks = new Set(); // files whose counter went backwards (R12)
    this.replaceOwn = false; // the user confirmed replacing our own unreadable file
    this.error = null;
    this.lastSuccess = null;
    this.lastPull = null;
    this.lastPush = null;
    this.lastLocalChange = null;
    this.lastAttempt = null; // end of the latest round, successful or not
  }

  // ── Text ─────────────────────────────────────────────────────────────────

  text(code, details = {}) {
    const message = this.messages[code] ?? code;
    return typeof message === "function" ? message(details) : message;
  }

  fail(code, options = {}, details = {}) {
    return new RepoSyncError(code, this.text(code, details), options);
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  /** { repo, project, secret, token, deviceId, fresh } or null when not set up. */
  get settings() {
    try {
      const saved = JSON.parse(this.storage.getItem(this.keys.settings));
      if (!validRepo(saved?.repo) || !validSecret(saved.secret) || !validProject(saved.project)) return null;
      return {
        repo: saved.repo,
        project: saved.project,
        secret: saved.secret,
        token: typeof saved.token === "string" && saved.token ? saved.token : null,
        deviceId: this.deviceId(),
        // This device created the secret and has not written yet: R7 applies to its first write.
        fresh: saved.fresh === true,
      };
    } catch {
      return null;
    }
  }

  /** This device's devices directory, e.g. "my-app/devices". */
  get dir() {
    return devicesDir(this.settings?.project ?? this.defaultProject);
  }

  isConfigured() {
    return Boolean(this.settings?.token);
  }

  /** Joined from a link but no token entered on this device yet. */
  needsToken() {
    const settings = this.settings;
    return Boolean(settings && !settings.token);
  }

  save({ repo, project, secret, token = null, fresh = false }) {
    this.storage.setItem(this.keys.settings, JSON.stringify({ repo, project, secret, token, fresh }));
  }

  /** 16 random bytes, base64url without padding: the 22-character secret of SPEC.md §2 (R2). */
  newSecret() {
    return btoa(String.fromCharCode(...this.randomBytes(16)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  }

  /** Kept for life (SPEC.md §2), so a returning device replaces its own file instead of leaving a stray one. */
  deviceId() {
    const saved = this.storage.getItem(this.keys.deviceId);
    if (/^[0-9a-f]{16}$/.test(saved || "")) return saved;
    const id = Array.from(this.randomBytes(8), (b) => b.toString(16).padStart(2, "0")).join("");
    this.storage.setItem(this.keys.deviceId, id);
    return id;
  }

  /**
   * Check the repository and token, then save them and start syncing. This is the explicit user action
   * that may create a new secret (R6). Keeps this device's secret for the same repository and project;
   * otherwise makes a new one, unless the project already holds files (R5). Resolves to { private } so
   * the caller can warn about a public repository.
   */
  async connect({ repo, token, project }) {
    repo = String(repo || "").trim();
    token = String(token || "").trim();
    if (!validRepo(repo)) throw this.fail("invalid-repo", { kind: "input" });
    const existing = this.settings;
    // Without an explicit project a device keeps the one it has for this repository.
    project =
      project === undefined
        ? existing?.repo === repo
          ? existing.project
          : this.defaultProject
        : String(project)
            .trim()
            .replace(/^\/+|\/+$/g, "");
    if (!validProject(project)) throw this.fail("invalid-project", { kind: "input" });
    if (!validToken(token)) throw this.fail("invalid-token", { kind: "input" });
    const info = await this.verify(repo, token);
    // The key belongs to one (repository, project) pair (SPEC.md §2): moving to another means a new
    // key, so that (say) a development repository never shares a key with the real one.
    const same = existing?.repo === repo && existing.project === project;
    // A device without the key would invent its own, which cannot read the files already there (R5).
    if (!same && (await this.hasDeviceFiles(repo, token, project))) throw this.fail("repo-has-data");
    this.stop();
    this.resetState();
    this.save({
      repo,
      project,
      token,
      secret: same ? existing.secret : this.newSecret(),
      fresh: same ? existing.fresh : true,
    });
    await this.start(); // the first round, so problems show up straight away
    return info;
  }

  async verify(repo, token) {
    const response = await this.request("GET", `/repos/${repo}`, { token });
    if (!response.ok) throw this.errorFor(response, "check the repository");
    const info = await response.json();
    if (info.permissions && info.permissions.push === false) throw this.fail("read-only-token");
    return { private: info.private !== false };
  }

  /** Does the project's devices directory hold any snapshot? */
  async hasDeviceFiles(repo, token, project) {
    const files = await this.listSnapshots(repo, devicesDir(project), { token });
    return files.length > 0;
  }

  /** The snapshot entries of a devices directory ([] when it does not exist), unconditionally. */
  async listSnapshots(repo, dir, { token } = {}) {
    const response = await this.request("GET", `/repos/${repo}/contents/${dir}`, { token });
    if (response.status === 404) return [];
    if (!response.ok) throw this.errorFor(response, "check the repository");
    return (await response.json()).filter((file) => file.type === "file" && DEVICE_FILE.test(file.name));
  }

  /** The link another device opens (SPEC.md §7). It carries the repository and key, never the token or appId. */
  link(base) {
    const settings = this.settings;
    if (!settings) return null;
    const params = { repo: settings.repo };
    if (settings.project) params.project = settings.project;
    params.secret = settings.secret;
    return `${base}#${new URLSearchParams(params)}`;
  }

  /** Join from a page's location.hash. Returns true when it held a valid link. */
  joinFromHash(hash) {
    const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
    const repo = params.get("repo");
    const secret = params.get("secret");
    const project = params.get("project") ?? ""; // no project means the repository root (SPEC.md §7)
    const host = params.get("host") ?? "github";
    if (host !== "github" || !validRepo(repo) || !validSecret(secret) || !validProject(project)) return false;
    const existing = this.settings;
    if (existing?.repo === repo && existing.secret === secret && existing.project === project) return true;
    this.stop();
    this.resetState();
    this.save({ repo, project, secret, token: existing?.repo === repo ? existing.token : null });
    return true;
  }

  /**
   * Restore the key and repository from a recovery record (src/recovery.js), with no link. A record
   * carries the key, so the "repository already holds data" refusal does not apply. Keeps an existing
   * token for the same repository; otherwise a new token is asked for.
   */
  joinFromRecord(record) {
    let parsed;
    try {
      parsed = parseRecord(record); // R9, R10: unknown or contradictory records are never used
    } catch {
      throw this.fail(record?.schema === RECORD_SCHEMA ? "record-invalid" : "record-unsupported", { kind: "input" });
    }
    // The appId is part of the key, so another app's record could never read this app's files.
    if (parsed.app !== this.appId) throw this.fail("record-wrong-app", { kind: "input" });
    const params = { repo: parsed.repo, project: parsed.project, secret: parsed.secret };
    if (!this.joinFromHash(`#${new URLSearchParams(params)}`)) throw this.fail("record-invalid", { kind: "input" });
    // joinFromHash stops sync when the key changes; resume if we still have a token.
    if (this.isConfigured()) this.start();
    return true;
  }

  /** Forget the repository, key and token on this device. Data, device id and counters stay. */
  disconnect() {
    this.stop();
    this.resetState();
    this.storage.removeItem(this.keys.settings);
    this.notify();
  }

  resetState() {
    this.etag = null;
    this.ownSha = null;
    this.known.clear();
    this.unreadable.clear();
    this.newer.clear();
    this.skipped.clear();
    this.rollbacks.clear();
    this.replaceOwn = false;
    this.error = null;
    this.lastSuccess = null;
    this.lastPull = null;
    this.lastPush = null;
    this.lastLocalChange = null;
    this.dirty = false;
  }

  // ── Encryption (format v2, src/format.js) ────────────────────────────────

  async encrypt(state, counter) {
    const { secret, project, deviceId } = this.settings;
    return format.seal({
      secret,
      appId: this.appId,
      project,
      deviceId,
      counter,
      plaintext: state,
      iv: this.randomBytes(format.IV_BYTES),
      subtle: this.subtle,
    });
  }

  /** Open a snapshot by its file name. Returns format.open's { outcome, counter?, plaintext? }. */
  async readFile(name, bytes) {
    const { secret, project } = this.settings;
    return format.open({
      secret,
      appId: this.appId,
      project,
      deviceId: name.slice(0, 16), // the AAD binds the file to the device it is named for
      file: bytes,
      subtle: this.subtle,
    });
  }

  // ── Counters (SPEC.md §5, R11-R12) ───────────────────────────────────────
  // The highest counter seen per device, kept per (repository, project): a counter from another
  // dataset means nothing here. Best effort, as the spec says: clearing storage forgets it.

  dataset() {
    const { repo, project } = this.settings;
    return JSON.stringify([repo, project]);
  }

  counters() {
    try {
      const saved = JSON.parse(this.storage.getItem(this.keys.counters));
      if (saved?.dataset === this.dataset() && saved.seen && typeof saved.seen === "object") return saved.seen;
    } catch {
      // unreadable: start again, which can only miss a rollback, never cause a false one
    }
    return {};
  }

  /** Remember a counter for a device. True when it is lower than one already seen: a rollback. */
  noteCounter(deviceId, counter) {
    const seen = this.counters();
    const highest = Number.isSafeInteger(seen[deviceId]) ? seen[deviceId] : 0;
    if (counter < highest) return true; // R12: report it, and never lower the remembered value
    if (counter > highest) {
      seen[deviceId] = counter;
      this.storage.setItem(this.keys.counters, JSON.stringify({ dataset: this.dataset(), seen }));
    }
    return false; // an equal counter is not a rollback: two tabs can write the same value
  }

  // ── GitHub API ───────────────────────────────────────────────────────────

  async request(method, path, { token, body, etag, raw = false } = {}) {
    const headers = {
      Authorization: `Bearer ${token ?? this.settings?.token}`,
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (etag) headers["If-None-Match"] = etag;
    if (body) headers["Content-Type"] = "application/json";
    try {
      return await this.fetch(`https://api.github.com${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
    } catch {
      throw this.fail("network", { kind: "network" });
    }
  }

  errorFor(response, action) {
    const status = response.status;
    let code = "http";
    if (status === 401) code = "token-rejected";
    else if (status === 403) code = response.headers.get("X-RateLimit-Remaining") === "0" ? "rate-limited" : "forbidden";
    else if (status === 404) code = "not-found";
    return this.fail(code, { status }, { status, action });
  }

  static base64(bytes) {
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  }

  // ── Syncing ──────────────────────────────────────────────────────────────

  /** Read other devices' files and merge them into the document. True if anything changed. */
  async pull() {
    const { repo, deviceId } = this.settings;
    const ownName = `${deviceId}.bin`;
    const dir = `/repos/${repo}/contents/${this.dir}`;
    const response = await this.request("GET", dir, { etag: this.etag });
    if (response.status === 304) return false;
    let files = [];
    if (response.status === 404) {
      this.etag = null; // nothing published yet
    } else if (!response.ok) {
      throw this.errorFor(response, "list the synced files");
    } else {
      this.etag = response.headers.get("ETag");
      files = (await response.json()).filter((file) => file.type === "file" && DEVICE_FILE.test(file.name));
    }
    const own = files.find((file) => file.name === ownName);
    this.ownSha = own?.sha || null;
    if (!own) this.dirty = true; // we have published nothing yet

    let changed = false;
    this.unreadable.clear();
    this.newer.clear();
    const present = new Set(files.map((file) => file.name));
    for (const name of this.rollbacks) if (!present.has(name)) this.rollbacks.delete(name);
    for (const file of files) {
      if (this.known.get(file.name) === file.sha) continue;
      const skip = this.skipped.get(file.name);
      if (skip?.sha === file.sha) {
        // Already found unusable at this version of the file: report it, don't refetch it.
        if (skip.kind === "newer") this.newer.add(file.name);
        else this.unreadable.set(file.name, skip.kind);
        continue;
      }
      const content = await this.request("GET", `${dir}/${file.name}`, { raw: true });
      if (!content.ok) throw this.errorFor(content, "download a synced file");
      const result = await this.readFile(file.name, new Uint8Array(await content.arrayBuffer()));
      if (result.outcome !== "ok") {
        // newer: never read as ours, never overwritten. The others: kept and reported (R3).
        if (result.outcome === "newer") this.newer.add(file.name);
        else this.unreadable.set(file.name, result.outcome);
        this.skipped.set(file.name, { sha: file.sha, kind: result.outcome });
        continue;
      }
      this.skipped.delete(file.name);
      if (this.noteCounter(file.name.slice(0, 16), result.counter)) {
        this.rollbacks.add(file.name);
        // R12: our own file went back; publishing again with a higher counter repairs it.
        if (file.name === ownName) this.dirty = true;
      } else {
        this.rollbacks.delete(file.name);
      }
      // Merging even a rolled-back state is harmless: the merge is idempotent (SPEC.md §1).
      this.Y.applyUpdate(this.doc, result.plaintext, this.origin);
      this.known.set(file.name, file.sha);
      changed = true;
    }
    // We never overwrite our own file silently: if we cannot read it, it may hold data nothing else
    // has (R3). Publishing is held back until the user confirms with replaceOwnFile().
    if (this.replaceOwn && this.unreadable.delete(ownName)) this.dirty = true;
    this.lastPull = this.now();
    return changed;
  }

  /** Our own published file exists but cannot be used: { reason: outcome } or null. */
  ownFileProblem() {
    const name = `${this.settings?.deviceId}.bin`;
    if (this.newer.has(name)) return { reason: "newer" };
    const outcome = this.unreadable.get(name);
    return outcome ? { reason: outcome } : null;
  }

  /**
   * The user's explicit choice to publish over our own unreadable file (R3). Whatever it holds is lost
   * from the repository (this device's data is not). Never for a newer-version file.
   */
  async replaceOwnFile() {
    const reason = this.ownFileProblem()?.reason;
    if (!UNREADABLE.has(reason)) return;
    this.replaceOwn = true;
    this.unreadable.delete(`${this.settings.deviceId}.bin`);
    this.dirty = true;
    // If a round is already running, it is queued and needs the flag; otherwise this round is the one
    // the user confirmed, so the flag must not outlive it (even when the push fails).
    const queued = this.busy;
    await this.sync();
    if (!queued) this.replaceOwn = false;
  }

  /** Publish this device's full state to its own file. */
  async push() {
    const settings = this.settings;
    const { repo, deviceId } = settings;
    const name = `${deviceId}.bin`;
    const path = `/repos/${repo}/contents/${this.dir}/${name}`;
    // R7: a device that created its secret lists again right before its first write, and stops if
    // another device has published meanwhile. It narrows the race; R6 is the real guard.
    if (settings.fresh && !this.ownSha) {
      const others = (await this.listSnapshots(repo, this.dir)).filter((file) => file.name !== name);
      if (others.length) throw this.fail("repo-has-data");
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const seen = this.changeCount;
      // R11: one more than the highest counter written or read from our own file (read in pull()).
      const counter = (this.counters()[deviceId] ?? 0) + 1;
      const content = await this.encrypt(this.Y.encodeStateAsUpdate(this.doc), counter);
      const body = { message: `Sync from device ${deviceId.slice(0, 8)}`, content: RepoSync.base64(content) };
      if (this.ownSha) body.sha = this.ownSha;
      const response = await this.request("PUT", path, { body });
      if (response.ok) {
        const written = await response.json();
        this.ownSha = written.content.sha;
        this.known.set(name, this.ownSha);
        this.noteCounter(deviceId, counter);
        this.rollbacks.delete(name);
        if (settings.fresh) this.save({ ...this.settings, fresh: false });
        if (this.changeCount === seen) this.dirty = false;
        this.replaceOwn = false;
        this.lastPush = this.now();
        return;
      }
      // R4: our idea of the file's version was stale (another tab of this device wrote it). Merge
      // what is there, then try once more; a second failure ends the round.
      if ((response.status === 409 || response.status === 422) && attempt === 0) {
        this.etag = null;
        await this.pull();
        continue;
      }
      throw this.errorFor(response, "save your data");
    }
  }

  /** One round: merge what others published, then publish our changes if there are any (R8). */
  async sync() {
    if (!this.isConfigured()) return;
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    this.notify();
    try {
      await this.pull();
      if (this.dirty && !this.ownFileProblem()) await this.push();
      this.error = null;
      this.lastSuccess = this.now();
    } catch (error) {
      this.error = error instanceof RepoSyncError ? error : this.fail("unexpected", {}, { detail: String(error) });
    } finally {
      this.busy = false;
      this.lastAttempt = this.now();
      this.notify();
      if (this.again) {
        this.again = false;
        this.schedulePush(0);
      }
    }
  }

  schedulePush(delay = RepoSync.PUSH_DELAY_MS) {
    if (!this.autoSchedule) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => this.sync(), delay);
  }

  /** Begin syncing in the background. Resolves when the first round finishes. */
  start() {
    if (!this.isConfigured() || this.running) return null;
    this.running = true;
    this.onUpdate = (_update, origin) => {
      if (origin === this.origin) return;
      this.changeCount++;
      this.dirty = true;
      this.lastLocalChange = this.now();
      this.schedulePush();
    };
    this.doc.on("update", this.onUpdate);
    if (this.autoSchedule) {
      const wake = () => {
        if (!this.isHidden()) this.sync();
      };
      this.interval = setInterval(wake, RepoSync.POLL_MS);
      // Pull when the page becomes visible or the network returns (SPEC.md §6, Round). The app
      // supplies the hooks; see browserHooks() in src/browser.js.
      this.offWake = this.onWake ? this.onWake(wake) : null;
    }
    return this.sync();
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.doc.off("update", this.onUpdate);
    clearTimeout(this.pushTimer);
    clearInterval(this.interval);
    this.offWake?.();
    this.offWake = null;
  }

  // ── Status ───────────────────────────────────────────────────────────────

  /**
   * { state, code, message }. state is one of: off, needs-token, syncing, ok, offline, error,
   * needs-update, own-file-unreadable (with canReplace) or rollback. code names the message, so an
   * app can show its own text.
   */
  status() {
    const settings = this.settings;
    const say = (state, code, extra = {}, details = {}) => ({ state, code, message: this.text(code, details), ...extra });
    if (!settings) return { state: "off", code: "off", message: "" };
    if (!settings.token) return say("needs-token", "needs-token");
    if (this.error)
      return {
        state: this.error.kind === "network" ? "offline" : "error",
        code: this.error.code,
        message: this.error.message,
      };
    const ownName = `${settings.deviceId}.bin`;
    const own = this.ownFileProblem();
    if (own?.reason === "newer") return say("needs-update", "own-file-newer");
    if (own) {
      if (own.reason === "damaged") return say("own-file-unreadable", "own-file-damaged", { canReplace: true });
      if (own.reason === "malformed") return say("own-file-unreadable", "own-file-malformed", { canReplace: true });
      // wrong-key: do other devices' files read with this key? If so the key is right and only our
      // old file is stale; if none do and some fail the key check, this device's key is the wrong one.
      const othersRead = [...this.known.keys()].some((name) => name !== ownName);
      const othersWrongKey = [...this.unreadable].some(([name, outcome]) => name !== ownName && outcome === "wrong-key");
      if (othersWrongKey && !othersRead) return say("own-file-unreadable", "key-mismatch", { canReplace: false });
      return say("own-file-unreadable", othersRead ? "own-file-old-key" : "own-file-unchecked", { canReplace: true });
    }
    if (this.newer.size) return say("needs-update", "newer-file");
    if (this.unreadable.size) {
      const of = (outcome) => [...this.unreadable].filter(([, o]) => o === outcome).map(([name]) => name);
      const wrongKey = of("wrong-key");
      if (wrongKey.length) {
        // Our own file reads fine, so this device's key is the one that wrote it: the other device is
        // the one with a different key.
        const ownReadable = Boolean(this.ownSha) && !this.unreadable.has(ownName);
        return say("error", ownReadable ? "other-device-key" : "this-device-key", {}, { names: wrongKey.slice(0, 3) });
      }
      const damaged = of("damaged");
      if (damaged.length) return say("error", "damaged-file", {}, { names: damaged.slice(0, 3) });
      return say("error", "malformed-file", {}, { names: of("malformed").slice(0, 3) });
    }
    if (this.rollbacks.size) return say("rollback", "rollback", {}, { names: [...this.rollbacks].slice(0, 3) });
    if (this.busy || !this.lastSuccess) return say("syncing", "syncing");
    return say("ok", "ok");
  }

  onChange(listener) {
    this.listeners.push(listener);
  }

  notify() {
    this.listeners.forEach((listener) => listener());
  }
}
