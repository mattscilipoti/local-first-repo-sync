/**
 * GitHubSync - syncs the Yjs document through a private GitHub repository.
 *
 * Each device owns one file, `[<project>/]devices/<deviceId>.bin`, holding the device's full Yjs state
 * encrypted with AES-GCM (key derived from a shared secret). A device only ever writes its
 * own file, so devices never overwrite each other; each one reads the others' files and
 * merges them with Yjs. Devices do not need to be open at the same time, and GitHub only
 * ever sees ciphertext.
 *
 * Talks to the GitHub REST "contents" API from the browser. Needs a fine-grained access
 * token limited to the one repository with "Contents: Read and write". The token stays on
 * the device (localStorage); the shared secret travels in a link (URL fragment) and the
 * token never does.
 *
 * Yjs, fetch, storage and crypto are injected so tests can run it without a network.
 */
class GitHubSyncError extends Error {
  constructor(message, { status = 0, kind = "api" } = {}) {
    super(message);
    this.status = status;
    this.kind = kind; // "api" | "network"
  }
}

class GitHubSync {
  static STORAGE_KEY = "ettGithubSync";
  // Identifies this browser's file in the repository. Kept when the device disconnects, so
  // joining again replaces its old file instead of leaving a stray one behind.
  static DEVICE_KEY = "ettGithubDeviceId";
  static DIR = "devices";
  /** Every device keeps its files in <PROJECT>/devices/, so one repository can serve several apps. */
  static PROJECT = "squirrel-tracks";
  static PUSH_DELAY_MS = 10000;
  static POLL_MS = 60000;
  static Error = GitHubSyncError;

  constructor({
    Y,
    doc,
    storage,
    fetch,
    randomBytes,
    subtle,
    autoSchedule = true,
    now = () => new Date(),
  } = {}) {
    this.Y = Y;
    this.doc = doc;
    this.storage = storage;
    this.fetchFn = fetch || ((...args) => globalThis.fetch(...args));
    this.randomBytes =
      randomBytes ||
      ((count) => globalThis.crypto.getRandomValues(new Uint8Array(count)));
    this.subtle = subtle || globalThis.crypto?.subtle;
    this.autoSchedule = autoSchedule;
    this.now = now;
    this.listeners = [];
    this.running = false;
    this.busy = false;
    this.again = false;
    this.dirty = false;
    this.changeCount = 0;
    this.etag = null;
    this.ownSha = null;
    this.known = new Map(); // file name -> sha already merged (or written by us)
    this.undecryptable = new Set();
    this.newer = new Set(); // files written by a newer version of the app
    this.skipped = new Map(); // file name -> { sha, kind }: unusable files not to refetch
    this.legacyEtag = null; // listing of the old device folder while migrating
    this.replaceOwn = false; // the user confirmed replacing our own unreadable file
    this.error = null;
    this.lastSuccess = null;
    this.lastPull = null;
    this.lastPush = null;
    this.lastLocalChange = null;
    this.lastAttempt = null; // end of the latest round, successful or not
    this.keyPromise = null;
    // Devices set up before the id had its own storage key kept it inside the settings.
    const legacyId = this.settings?.deviceId;
    if (legacyId && !this.storage.getItem(GitHubSync.DEVICE_KEY))
      this.storage.setItem(GitHubSync.DEVICE_KEY, legacyId);
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  /** { repo, project, secret, token, deviceId } or null when not set up. */
  get settings() {
    try {
      const saved = JSON.parse(this.storage.getItem(GitHubSync.STORAGE_KEY));
      if (!GitHubSync.validRepo(saved?.repo)) return null;
      if (!/^[A-Za-z0-9_-]{16,}$/.test(saved?.secret || "")) return null;
      return {
        repo: saved.repo,
        // A folder inside the repository that names the project; "" is the repository root.
        project: GitHubSync.validProject(saved.project) ? saved.project || "" : "",
        // After moving to another folder: the old device folder, still read (never written)
        // until it is deleted. "" when not migrating. (Older saves used legacy: true.)
        legacyDir: GitHubSync.legacyDirOf(saved),
        secret: saved.secret,
        token: typeof saved.token === "string" && saved.token ? saved.token : null,
        deviceId: /^[0-9a-f]{16}$/.test(saved.deviceId || "") ? saved.deviceId : null,
      };
    } catch {
      return null;
    }
  }

  static validRepo(repo) {
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || "");
  }

  /** "" (repository root) or a folder path such as "squirrel-tracks". */
  static validProject(project) {
    if (project === undefined || project === null || project === "") return true;
    return (
      typeof project === "string" &&
      project.length <= 100 &&
      project
        .split("/")
        .every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && !/^\.+$/.test(part))
    );
  }

  static legacyDirOf(saved) {
    const dir = saved?.legacyDir ?? (saved?.legacy === true ? GitHubSync.DIR : "");
    return dir && GitHubSync.projectFromDir(dir) !== null ? dir : "";
  }

  /** The folder holding the device files for a project. */
  static dirFor(project) {
    return project ? `${project}/${GitHubSync.DIR}` : GitHubSync.DIR;
  }

  /** The project a device folder belongs to, or null if it is not a device folder. */
  static projectFromDir(dir) {
    if (dir === GitHubSync.DIR) return "";
    const suffix = `/${GitHubSync.DIR}`;
    if (typeof dir !== "string" || !dir.endsWith(suffix)) return null;
    const project = dir.slice(0, -suffix.length);
    return project && GitHubSync.validProject(project) ? project : null;
  }

  /** This device's device-file folder, e.g. "squirrel-tracks/devices". */
  get dir() {
    return GitHubSync.dirFor(this.settings?.project);
  }

  static validToken(token) {
    return /^[A-Za-z0-9_]{20,}$/.test(token || "");
  }

  isConfigured() {
    return Boolean(this.settings?.token);
  }

  /** Joined from a link but no token entered on this device yet. */
  needsToken() {
    const settings = this.settings;
    return Boolean(settings && !settings.token);
  }

  save(settings) {
    this.storage.setItem(GitHubSync.STORAGE_KEY, JSON.stringify(settings));
    this.keyPromise = null;
  }

  newSecret() {
    return btoa(String.fromCharCode(...this.randomBytes(16)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  }

  deviceId() {
    const saved = this.storage.getItem(GitHubSync.DEVICE_KEY);
    if (/^[0-9a-f]{16}$/.test(saved || "")) return saved;
    const id = Array.from(this.randomBytes(8), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    this.storage.setItem(GitHubSync.DEVICE_KEY, id);
    return id;
  }

  /**
   * Check the repository and token, then save them and start syncing. Keeps this
   * device's secret if it has one, otherwise makes a new one. Resolves to
   * { private } so the caller can warn about a public repository.
   */
  async connect({ repo, token, project }) {
    repo = String(repo || "").trim();
    token = String(token || "").trim();
    if (!GitHubSync.validRepo(repo))
      throw new GitHubSyncError('Enter the repository as "owner/name".');
    const existing = this.settings;
    // Without an explicit folder a device keeps the one it has; one still on the repository
    // root (set up before project folders) moves into the app's folder, a migration below.
    project =
      project === undefined
        ? existing?.repo === repo && existing.project
          ? existing.project
          : GitHubSync.PROJECT
        : String(project)
            .trim()
            .replace(/^\/+|\/+$/g, "");
    if (!GitHubSync.validProject(project))
      throw new GitHubSyncError(
        "The project folder may only use letters, digits, dots, dashes, underscores and slashes.",
      );
    if (!GitHubSync.validToken(token))
      throw new GitHubSyncError("That does not look like a GitHub access token.");
    const info = await this.verify(repo, token);
    // The key belongs to one repository and project: moving to another means a new key, so
    // that (say) a development repository never shares a key with the real one.
    const sameDataset = existing?.repo === repo && existing.project === project;
    // Changing the project folder of an already-synced device is a migration, not a new
    // dataset: the key stays, and the old folder is still read until it is deleted.
    const migrating = existing?.repo === repo && existing.project !== project;
    const keptSecret = sameDataset || migrating ? existing.secret : null;
    const legacyDir = migrating
      ? GitHubSync.dirFor(existing.project)
      : sameDataset
        ? existing.legacyDir
        : "";
    // A device that has no key yet would invent its own, which cannot read the files of a
    // device that already published with a different one. It must join with that device's link.
    if (!keptSecret && (await this.hasDeviceFiles(repo, token, project)))
      throw new GitHubSyncError(
        "This repository already holds data from another device, which this device can't read without that device's sync link. On the other device open Advanced → Sync with GitHub → Copy link, and open that link here. (Or use a new, empty repository.)",
      );
    this.stop();
    this.resetState();
    this.save({
      repo,
      project,
      legacyDir,
      token,
      secret: keptSecret || this.newSecret(),
      deviceId: this.deviceId(),
    });
    await this.start(); // the first round, so problems show up straight away
    return info;
  }

  async verify(repo, token) {
    const response = await this.request("GET", `/repos/${repo}`, { token });
    if (!response.ok) throw this.errorFor(response, "check the repository");
    const info = await response.json();
    if (info.permissions && info.permissions.push === false)
      throw new GitHubSyncError(
        'The token can read this repository but not write to it. Give it "Contents: Read and write".',
      );
    return { private: info.private !== false };
  }

  /** Does the project's folder, or the repository root's old devices/ folder, hold device files? */
  async hasDeviceFiles(repo, token, project = "") {
    for (const dir of new Set([GitHubSync.dirFor(project), GitHubSync.DIR])) {
      const response = await this.request("GET", `/repos/${repo}/contents/${dir}`, {
        token,
      });
      if (response.status === 404) continue;
      if (!response.ok) throw this.errorFor(response, "check the repository");
      const files = await response.json();
      if (
        files.some(
          (file) => file.type === "file" && /^[0-9a-f]{16}\.bin$/.test(file.name),
        )
      )
        return true;
    }
    return false;
  }

  /** The link another device opens. It carries the repository and key, never the token. */
  link(base) {
    const settings = this.settings;
    if (!settings) return null;
    const params = { github: settings.repo, secret: settings.secret };
    if (settings.project) params.project = settings.project;
    return `${base}#${new URLSearchParams(params)}`;
  }

  /** Join from a page's location.hash. Returns true when it held a valid link. */
  joinFromHash(hash) {
    const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
    const repo = params.get("github");
    const secret = params.get("secret");
    const project = params.get("project") || "";
    if (
      !GitHubSync.validRepo(repo) ||
      !/^[A-Za-z0-9_-]{16,}$/.test(secret || "") ||
      !GitHubSync.validProject(project)
    )
      return false;
    const existing = this.settings;
    const same =
      existing?.repo === repo &&
      existing?.secret === secret &&
      existing?.project === project;
    if (same) return true;
    this.stop();
    this.resetState();
    this.save({
      repo,
      project,
      secret,
      token: existing?.repo === repo ? existing.token : null,
      deviceId: this.deviceId(),
    });
    return true;
  }

  /**
   * Restore the key and repository from a recovery record (see recovery.js), with no link.
   * A record carries the key, so the "repository already holds data" refusal does not apply.
   * Keeps an existing token for the same repository; otherwise a new token is asked for.
   */
  joinFromRecord(record) {
    if (
      record?.schema !== "local-first-recovery/1" ||
      GitHubSync.projectFromDir(record.folder) === null ||
      record.format?.version !== 1
    )
      throw new GitHubSyncError(
        "That recovery record can't be used by this app version.",
      );
    const params = { github: record.repo, secret: record.secret };
    const project = GitHubSync.projectFromDir(record.folder);
    if (project) params.project = project;
    const ok = this.joinFromHash(`#${new URLSearchParams(params)}`);
    if (!ok) throw new GitHubSyncError("The recovery record is not valid.");
    // joinFromHash stops sync when the key changes; resume if we still have a token.
    if (this.isConfigured()) this.start();
    return true;
  }

  /** Forget the repository, key and token on this device. Data stays. */
  disconnect() {
    this.stop();
    this.resetState();
    this.storage.removeItem(GitHubSync.STORAGE_KEY);
    this.keyPromise = null;
    this.notify();
  }

  resetState() {
    this.etag = null;
    this.ownSha = null;
    this.known.clear();
    this.undecryptable.clear();
    this.newer.clear();
    this.skipped.clear();
    this.legacyEtag = null;
    this.replaceOwn = false;
    this.error = null;
    this.lastSuccess = null;
    this.lastPull = null;
    this.lastPush = null;
    this.lastLocalChange = null;
    this.dirty = false;
  }

  // ── Encryption ───────────────────────────────────────────────────────────

  key() {
    this.keyPromise ||= (async () => {
      const encoder = new TextEncoder();
      const material = await this.subtle.importKey(
        "raw",
        encoder.encode(this.settings.secret),
        "PBKDF2",
        false,
        ["deriveKey"],
      );
      return this.subtle.deriveKey(
        {
          name: "PBKDF2",
          salt: encoder.encode("squirrel-tracks-github-sync-v1"),
          iterations: 200000,
          hash: "SHA-256",
        },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    return this.keyPromise;
  }

  /** Layout: [version 1][12-byte IV][AES-GCM ciphertext]. */
  async encrypt(bytes) {
    const iv = this.randomBytes(12);
    const cipher = new Uint8Array(
      await this.subtle.encrypt({ name: "AES-GCM", iv }, await this.key(), bytes),
    );
    const out = new Uint8Array(1 + iv.length + cipher.length);
    out[0] = 1;
    out.set(iv, 1);
    out.set(cipher, 1 + iv.length);
    return out;
  }

  async decrypt(bytes) {
    if (bytes[0] !== 1 || bytes.length < 30) throw new Error("Not a sync file.");
    return new Uint8Array(
      await this.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(1, 13) },
        await this.key(),
        bytes.slice(13),
      ),
    );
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
      return await this.fetchFn(`https://api.github.com${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
    } catch {
      throw new GitHubSyncError("Can't reach GitHub. Check your connection.", {
        kind: "network",
      });
    }
  }

  errorFor(response, action) {
    const status = response.status;
    let message;
    if (status === 401) {
      message =
        "GitHub rejected the access token (wrong, expired or revoked). Make a new one, then open Advanced → Sync with GitHub → Change access token.";
    } else if (status === 403) {
      message =
        response.headers.get("X-RateLimit-Remaining") === "0"
          ? "GitHub's rate limit was reached. It will recover on its own."
          : 'The token is not allowed to do that. Give it "Contents: Read and write" on this repository.';
    } else if (status === 404) {
      message = "Repository not found, or the token has no access to it.";
    } else {
      message = `GitHub returned an error (${status}) while trying to ${action}.`;
    }
    return new GitHubSyncError(message, { status });
  }

  static base64(bytes) {
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  }

  // ── Syncing ──────────────────────────────────────────────────────────────

  /** Read other devices' files and merge them into the document. True if anything changed. */
  async pull() {
    const changed = await this.pullFolder();
    const legacyChanged = await this.pullLegacy();
    if (legacyChanged) this.dirty = true; // republish what came from the old folder
    return changed || legacyChanged;
  }

  /**
   * While migrating from one device folder to another, merge the old folder's files too. Read-only: nothing there is written or deleted. When the folder
   * is gone, the migration is over and the flag is cleared.
   */
  async pullLegacy() {
    const settings = this.settings;
    if (!settings?.legacyDir) return false;
    const dir = `/repos/${settings.repo}/contents/${settings.legacyDir}`;
    const response = await this.request("GET", dir, { etag: this.legacyEtag });
    if (response.status === 304) return false;
    if (response.status === 404) {
      this.legacyEtag = null;
      this.save({ ...settings, legacyDir: "" });
      return false;
    }
    if (!response.ok) throw this.errorFor(response, "list the old device files");
    this.legacyEtag = response.headers.get("ETag");
    const files = (await response.json()).filter(
      (file) => file.type === "file" && /^[0-9a-f]{16}\.bin$/.test(file.name),
    );
    let changed = false;
    for (const file of files) {
      const key = `legacy/${file.name}`;
      if (this.known.get(key) === file.sha) continue;
      const content = await this.request("GET", `${dir}/${file.name}`, { raw: true });
      if (!content.ok) throw this.errorFor(content, "download an old device file");
      let state;
      try {
        const bytes = new Uint8Array(await content.arrayBuffer());
        if (bytes[0] > 1) continue; // a newer app's file: leave it alone
        state = await this.decrypt(bytes);
      } catch {
        continue; // not readable with this key: nothing to merge
      }
      this.Y.applyUpdate(this.doc, state, "github");
      this.known.set(key, file.sha);
      changed = true;
    }
    return changed;
  }

  async pullFolder() {
    const { repo, deviceId } = this.settings;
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
      files = (await response.json()).filter(
        (file) => file.type === "file" && /^[0-9a-f]{16}\.bin$/.test(file.name),
      );
    }
    const own = files.find((file) => file.name === `${deviceId}.bin`);
    this.ownSha = own?.sha || null;
    if (!own) this.dirty = true; // we have published nothing yet

    let changed = false;
    this.undecryptable.clear();
    this.newer.clear();
    for (const file of files) {
      if (this.known.get(file.name) === file.sha) continue;
      const skip = this.skipped.get(file.name);
      if (skip?.sha === file.sha) {
        // Already found unusable at this version of the file: report it, don't refetch it.
        (skip.kind === "newer" ? this.newer : this.undecryptable).add(file.name);
        continue;
      }
      const content = await this.request("GET", `${dir}/${file.name}`, { raw: true });
      if (!content.ok) throw this.errorFor(content, "download a synced file");
      let state;
      try {
        const bytes = new Uint8Array(await content.arrayBuffer());
        if (bytes[0] > 1) {
          // Written by a newer version of the app: never read it as ours, never overwrite it.
          this.newer.add(file.name);
          this.skipped.set(file.name, { sha: file.sha, kind: "newer" });
          continue;
        }
        state = await this.decrypt(bytes);
      } catch {
        this.undecryptable.add(file.name);
        this.skipped.set(file.name, { sha: file.sha, kind: "key" });
        continue;
      }
      this.Y.applyUpdate(this.doc, state, "github");
      this.known.set(file.name, file.sha);
      changed = true;
    }
    // We never overwrite our own file silently: if we cannot read it, it was written under
    // another key (or by a newer app), and it may hold data nothing else has. Publishing is
    // held back until the user confirms with replaceOwnFile().
    if (this.replaceOwn && this.undecryptable.delete(`${deviceId}.bin`))
      this.dirty = true;
    this.lastPull = this.now();
    return changed;
  }

  /** Our own published file exists but cannot be used: { reason: "key" | "newer" } or null. */
  ownFileProblem() {
    const name = `${this.settings?.deviceId}.bin`;
    if (this.newer.has(name)) return { reason: "newer" };
    if (this.undecryptable.has(name)) return { reason: "key" };
    return null;
  }

  /**
   * The user's explicit choice to publish over our own unreadable file. Whatever it holds is
   * lost from the repository (this device's data is not). Never for a newer-app file.
   */
  async replaceOwnFile() {
    if (this.ownFileProblem()?.reason !== "key") return;
    this.replaceOwn = true;
    this.undecryptable.delete(`${this.settings.deviceId}.bin`);
    this.dirty = true;
    // If a round is already running, it is queued and needs the flag; otherwise this round
    // is the one the user confirmed, so the flag must not outlive it (even when the push fails).
    const queued = this.busy;
    await this.sync();
    if (!queued) this.replaceOwn = false;
  }

  /** Publish this device's full state to its own file. */
  async push() {
    const { repo, deviceId } = this.settings;
    const name = `${deviceId}.bin`;
    const path = `/repos/${repo}/contents/${this.dir}/${name}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const seen = this.changeCount;
      const content = await this.encrypt(this.Y.encodeStateAsUpdate(this.doc));
      const body = {
        message: `Sync from device ${deviceId.slice(0, 8)}`,
        content: GitHubSync.base64(content),
      };
      if (this.ownSha) body.sha = this.ownSha;
      const response = await this.request("PUT", path, { body });
      if (response.ok) {
        const written = await response.json();
        this.ownSha = written.content.sha;
        this.known.set(name, this.ownSha);
        if (this.changeCount === seen) this.dirty = false;
        this.replaceOwn = false;
        this.lastPush = this.now();
        return;
      }
      // Our idea of the file's version was stale (another tab of this device wrote it).
      // Merge what is there, then try once more.
      if ((response.status === 409 || response.status === 422) && attempt === 0) {
        this.etag = null;
        await this.pull();
        continue;
      }
      throw this.errorFor(response, "save your data");
    }
  }

  /** One round: merge what others published, then publish our changes if there are any. */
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
      this.error =
        error instanceof GitHubSyncError ? error : new GitHubSyncError(String(error));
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

  schedulePush(delay = GitHubSync.PUSH_DELAY_MS) {
    if (!this.autoSchedule) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => this.sync(), delay);
  }

  /** Begin syncing in the background. Resolves when the first round finishes. */
  start() {
    if (!this.isConfigured() || this.running) return null;
    this.running = true;
    this.onUpdate = (_update, origin) => {
      if (origin === "github") return;
      this.changeCount++;
      this.dirty = true;
      this.lastLocalChange = this.now();
      this.schedulePush();
    };
    this.doc.on("update", this.onUpdate);
    if (this.autoSchedule) {
      this.interval = setInterval(() => {
        if (!globalThis.document?.hidden) this.sync();
      }, GitHubSync.POLL_MS);
      this.onVisible = () => {
        if (!globalThis.document.hidden) this.sync();
      };
      this.onOnline = () => this.sync();
      globalThis.document?.addEventListener("visibilitychange", this.onVisible);
      globalThis.addEventListener?.("online", this.onOnline);
    }
    return this.sync();
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.doc.off("update", this.onUpdate);
    clearTimeout(this.pushTimer);
    clearInterval(this.interval);
    globalThis.document?.removeEventListener("visibilitychange", this.onVisible);
    globalThis.removeEventListener?.("online", this.onOnline);
  }

  // ── Status ───────────────────────────────────────────────────────────────

  /** { state, message }: off, needs-token, syncing, ok, offline, error, needs-update or own-file-unreadable. */
  status() {
    const settings = this.settings;
    if (!settings) return { state: "off", message: "" };
    if (!settings.token)
      return {
        state: "needs-token",
        message:
          "This device has your sync link but no access token, so it is not syncing yet. Open Advanced → Sync with GitHub and enter a token.",
      };
    if (this.error)
      return this.error.kind === "network"
        ? { state: "offline", message: this.error.message }
        : { state: "error", message: this.error.message };
    const own = this.ownFileProblem();
    if (own?.reason === "newer")
      return {
        state: "needs-update",
        message:
          "This device's synced file was written by a newer version of the app. Update the app (reload the page, or reinstall it) to keep syncing. Nothing was overwritten.",
      };
    if (own) {
      // Do other devices' files read with this key? If so the key is right and only our old
      // file is stale; if none do, this device's key is probably the wrong one.
      const ownName = `${this.settings.deviceId}.bin`;
      const othersRead = [...this.known.keys()].some((name) => name !== ownName);
      const othersFail = [...this.undecryptable].some((name) => name !== ownName);
      if (othersFail && !othersRead)
        return {
          state: "own-file-unreadable",
          canReplace: false,
          message:
            "This device's key does not match this repository: it can't read this device's file or any other device's. Don't replace anything yet. Open the sync link from your first device here, or use Restore from a recovery record (Advanced → Sync with GitHub). Once the right key is in place, this device can republish its data.",
        };
      return {
        state: "own-file-unreadable",
        canReplace: true,
        message: othersRead
          ? "This device's key is right (other devices' files read fine), but its own file in the repository was written under a different key, so nothing is being published from here. Open Advanced → Sync with GitHub and choose Replace this device's file: this device's data is kept and republished."
          : "This device's own file in the repository can't be read with this device's key, and no other device has published, so the key can't be checked. If you are sure this is the right key, open Advanced → Sync with GitHub and choose Replace this device's file; otherwise open the right sync link first.",
      };
    }
    if (this.newer.size)
      return {
        state: "needs-update",
        message:
          "Another device saved data with a newer version of the app. Update the app (reload the page) to read it.",
      };
    if (this.undecryptable.size) {
      const names = [...this.undecryptable].slice(0, 3).join(", ");
      // Our own file reads fine, so this device's key is the one that wrote it: the other
      // device is the one with a different key.
      const ownReadable =
        Boolean(this.ownSha) && !this.undecryptable.has(`${this.settings.deviceId}.bin`);
      return {
        state: "error",
        message: ownReadable
          ? `Another device's data could not be read (${names}): it was saved under a different key than this device's. On that device, open the sync link from this device (Advanced → Sync with GitHub → Copy link). Only if that device is gone for good, delete its file in the repository on GitHub.`
          : `Data from another device could not be decrypted (${names}): this device's key probably differs. Open the sync link from your first device here (or use Restore from a recovery record in Advanced → Sync with GitHub). Only if that device is gone for good, delete its file in the repository on GitHub.`,
      };
    }
    if (this.busy || !this.lastSuccess)
      return { state: "syncing", message: "Syncing with GitHub…" };
    return { state: "ok", message: "Synced with GitHub" };
  }

  onChange(listener) {
    this.listeners.push(listener);
  }

  notify() {
    this.listeners.forEach((listener) => listener());
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = GitHubSync;
}
