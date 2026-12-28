/**
 * RepoSync: syncs an app's state through a private GitHub repository (SPEC.md). The state is a Yjs document
 * (`Y` and `doc`), or anything that can encode itself, merge another's encoding and say when the app changed it
 * (`state`: { encode, merge, subscribe }; see yjsState in src/yjs-state.js).
 *
 * Each device owns one file, `<project>/devices/<deviceId>.bin`, holding the device's full state
 * encrypted in format v2 (src/format.js). A device only ever writes its own file (R1), so devices
 * never overwrite each other; each one reads the others' files and merges them into its own state. Devices do
 * not need to be open at the same time, and GitHub only ever sees ciphertext.
 *
 * Ported from Squirrel Tracks' GitHubSync (commit 3301357) and changed to format v2: HKDF key per
 * (appId, project), authenticated context, key check, rollback counter, `repo=` links and `/2`
 * recovery records. The old folder migration is gone (v2 starts fresh; see docs/extraction-plan.md).
 *
 * Everything the browser provides is injected (Yjs, fetch, storage, crypto, visibility and online
 * hooks), so it runs in Node tests and in any app without touching globals.
 *
 * The host is behind a transport (src/transports/github.js); RepoSync never builds a URL itself.
 */
import { POLL_INTERVAL_MS, PUSH_DELAY_MS, RATE_LIMIT_UNSTATED_WAIT_MS, RATE_LIMIT_UNSTATED_WAIT_CAP_MS, RATE_LIMIT_WAIT_CAP_MS } from "./timings.js";
import * as format from "./format.js";
import { RepoSyncError, isStateFromNewerApp, textFor } from "./errors.js";
import { devicesDir, snapshotsOf, validAppId, validProject, validRepo, validSecret, validToken } from "./names.js";
import { parseRecoveryRecord } from "./recovery.js";
import { yjsState } from "./yjs-state.js";
import { GitHubTransport } from "./transports/github.js";

export { RepoSyncError };

// The read outcomes (SPEC.md §5) that make a file unusable but are not "newer".
const UNREADABLE = new Set(["wrong-key", "damaged", "malformed"]);

export class RepoSync {
  // The values come from shared/timings.json, through the generated src/timings.js, so every implementation uses
  // the same ones. An app may still set these two on the class.
  static PUSH_DELAY_MS = PUSH_DELAY_MS;
  static POLL_MS = POLL_INTERVAL_MS;
  static Error = RepoSyncError;

  // Everything below is private (#): only the methods documented as API are public, so an app cannot
  // come to depend on internal state. Tests check behaviour through the API and the fake repository.
  #defaultProject;
  #keys;
  #state;
  #storage;
  #fetch;
  #randomBytes;
  #subtle;
  #backgroundSync;
  #now;
  #isHidden;
  #subscribeToWake;
  #text;
  #makeTransport;
  #repositoryOrigin;
  #listeners;
  #running;
  #busy;
  #again;
  #dirty;
  #changeCount;
  #etag;
  #ownSha;
  #known;
  #unreadable;
  #newer;
  #skipped;
  #rollbacks;
  #replaceOwn;
  #error;
  #pushTimer;
  #interval;
  #rateLimitedUntil = 0; // epoch ms: no request is sent before this
  #rateLimitsInARow = 0;
  #unsubscribeWake;
  #unsubscribeState;

  constructor({
    appId,
    project,
    Y,
    doc,
    state,
    storage,
    fetch,
    randomBytes,
    subtle,
    backgroundSync = true,
    now = () => new Date(),
    isHidden = () => false,
    subscribeToWake = null,
    messages = {},
    repositoryOrigin = "repo-sync",
    createTransport = (options) => new GitHubTransport(options),
  } = {}) {
    // appId is part of the key and the authenticated data (SPEC.md §2), so a missing or wrong one would
    // make every file unreadable. Refuse at construction rather than at the first sync.
    if (!validAppId(appId)) throw new Error('RepoSync needs an appId such as "my-app" (SPEC.md §2).');
    this.appId = appId;
    this.#defaultProject = project ?? appId; // SPEC.md §2: an app SHOULD default project to its appId
    if (!validProject(this.#defaultProject)) throw new Error(`"${this.#defaultProject}" is not a valid project.`);
    // Storage keys are namespaced by appId, so two apps on one origin never share settings.
    this.#keys = {
      connection: `${appId}:sync-connection`, // repo, project, secret, token: never log or export it
      deviceId: `${appId}:device-id`,
      highestCounters: `${appId}:highest-counters`,
      unpublishedChanges: `${appId}:unpublished-changes`, // "true" while there are changes not yet written
    };
    // The app's data, as three functions (see yjsState for the Yjs case). Give either `state`, or `Y` and `doc`.
    if (state && (Y || doc)) throw new Error("RepoSync takes either `state`, or `Y` and `doc`, not both.");
    if (!state) {
      if (!Y || !doc) throw new Error("RepoSync needs `state`, or `Y` and `doc` (a Yjs document).");
      state = yjsState({ Y, doc, repositoryOrigin });
    }
    for (const name of ["encode", "merge", "subscribe"]) {
      if (typeof state[name] !== "function") throw new Error(`RepoSync: state.${name} must be a function.`);
    }
    this.#state = state;
    this.#storage = storage;
    this.#fetch = fetch || ((...args) => globalThis.fetch(...args));
    this.#randomBytes = randomBytes || ((count) => globalThis.crypto.getRandomValues(new Uint8Array(count)));
    this.#subtle = subtle || globalThis.crypto?.subtle;
    this.#backgroundSync = backgroundSync;
    this.#now = now;
    this.#isHidden = isHidden;
    this.#subscribeToWake = subscribeToWake;
    this.#text = textFor(messages);
    this.#makeTransport = createTransport; // ({ repo, token, fetch, text }) => a transport; GitHub by default
    this.#repositoryOrigin = repositoryOrigin; // marks merges from the repository, so they are not pushed back (R8)
    this.#listeners = [];
    this.#running = false;
    this.#busy = false;
    this.#again = false;
    this.#dirty = this.#savedDirty(); // an edit made offline must still be published after a restart
    this.#changeCount = 0;
    this.#etag = null;
    this.#ownSha = null;
    this.#known = new Map(); // file name -> sha already merged (or written by us)
    this.#unreadable = new Map(); // file name -> "wrong-key" | "damaged" | "malformed"
    this.#newer = new Set(); // files written by a newer format version
    this.#skipped = new Map(); // file name -> { sha, kind }: unusable files not to refetch
    this.#rollbacks = new Set(); // files whose counter went backwards (R12)
    this.#replaceOwn = false; // the user confirmed replacing our own unreadable file
    this.#error = null;
    this.lastSuccess = null;
    this.lastPull = null;
    this.lastPush = null;
    this.lastLocalChange = null;
    this.lastAttempt = null; // end of the latest round, successful or not
  }

  // ── Text and transport ───────────────────────────────────────────────────

  #fail(code, options = {}, details = {}) {
    return new RepoSyncError(code, this.#text(code, details), options);
  }

  /** A transport for a repository and token. fetch is looked up on each call, so tests can swap it. */
  #transportFor(repo, token) {
    return this.#makeTransport({ repo, token, fetch: (...args) => this.#fetch(...args), text: this.#text });
  }

  /** The transport for the saved settings. */
  #transport() {
    const { repo, token } = this.settings;
    return this.#transportFor(repo, token);
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  /** { repo, project, secret, token, deviceId, newSecretUnwritten } or null when not set up. */
  get settings() {
    try {
      const saved = JSON.parse(this.#storage.getItem(this.#keys.connection));
      if (!validRepo(saved?.repo) || !validSecret(saved.secret) || !validProject(saved.project)) return null;
      return {
        repo: saved.repo,
        project: saved.project,
        secret: saved.secret,
        token: typeof saved.token === "string" && saved.token ? saved.token : null,
        deviceId: this.#deviceId(),
        // This device created the secret and has not written yet: R7 applies to its first write.
        newSecretUnwritten: saved.newSecretUnwritten === true,
      };
    } catch {
      return null;
    }
  }

  /** This device's devices directory, e.g. "my-app/devices". */
  get dir() {
    return devicesDir(this.settings?.project ?? this.#defaultProject);
  }

  isConfigured() {
    return Boolean(this.settings?.token);
  }

  /** Joined from a link but no token entered on this device yet. */
  needsToken() {
    const settings = this.settings;
    return Boolean(settings && !settings.token);
  }

  #save({ repo, project, secret, token = null, newSecretUnwritten = false }) {
    this.#storage.setItem(this.#keys.connection, JSON.stringify({ repo, project, secret, token, newSecretUnwritten }));
  }

  /** 16 random bytes, base64url without padding: the 22-character secret of SPEC.md §2 (R2). */
  #newSecret() {
    return btoa(String.fromCharCode(...this.#randomBytes(16)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  }

  /** Kept for life (SPEC.md §2), so a returning device replaces its own file instead of leaving a stray one. */
  #deviceId() {
    const saved = this.#storage.getItem(this.#keys.deviceId);
    if (/^[0-9a-f]{16}$/.test(saved || "")) return saved;
    const id = Array.from(this.#randomBytes(8), (b) => b.toString(16).padStart(2, "0")).join("");
    this.#storage.setItem(this.#keys.deviceId, id);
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
    if (!validRepo(repo)) throw this.#fail("invalid-repo", { kind: "input" });
    const existing = this.settings;
    // Without an explicit project a device keeps the one it has for this repository.
    project =
      project === undefined
        ? existing?.repo === repo
          ? existing.project
          : this.#defaultProject
        : String(project)
            .trim()
            .replace(/^\/+|\/+$/g, "");
    if (!validProject(project)) throw this.#fail("invalid-project", { kind: "input" });
    if (!validToken(token)) throw this.#fail("invalid-token", { kind: "input" });
    const info = await this.#transportFor(repo, token).verify();
    // The key belongs to one (repository, project) pair (SPEC.md §2): moving to another means a new
    // key, so that (say) a development repository never shares a key with the real one.
    const same = existing?.repo === repo && existing.project === project;
    // A device without the key would invent its own, which cannot read the files already there (R5).
    if (!same && (await this.#hasDeviceFiles(repo, token, project))) throw this.#fail("repo-has-data");
    this.stop();
    this.#resetState();
    this.#save({
      repo,
      project,
      token,
      secret: same ? existing.secret : this.#newSecret(),
      newSecretUnwritten: same ? existing.newSecretUnwritten : true,
    });
    await this.start(); // the first round, so problems show up straight away
    return info;
  }

  /** Does the project's devices directory hold any snapshot? */
  async #hasDeviceFiles(repo, token, project) {
    const { files } = await this.#transportFor(repo, token).list(devicesDir(project));
    return snapshotsOf(files).length > 0;
  }

  /** The link another device opens (SPEC.md §7). It carries the repository and key, never the token or appId. */
  syncLink(baseUrl) {
    const settings = this.settings;
    if (!settings) return null;
    const params = { repo: settings.repo }; // SPEC.md §7 order: repo, project, secret
    if (settings.project) params.project = settings.project;
    params.secret = settings.secret;
    return `${baseUrl}#${new URLSearchParams(params)}`;
  }

  /**
   * Join from a sync link: the whole link, or only its "#..." part (location.hash). False when it is not valid.
   *
   * Throws (code "link-replaces-connection") when this device is already set up with a different repository,
   * project or key, unless replaceConnection is true: the old key may exist nowhere else, and without it the files
   * already in the repository cannot be read. The app asks the user, then calls again with replaceConnection.
   */
  joinFromLink(link, { replaceConnection = false } = {}) {
    const text = String(link || "");
    const params = new URLSearchParams(text.includes("#") ? text.slice(text.indexOf("#") + 1) : text);
    const repo = params.get("repo");
    const secret = params.get("secret");
    const project = params.get("project") ?? ""; // no project means the repository root (SPEC.md §7)
    const host = params.get("host") ?? "github";
    if (host !== "github" || !validRepo(repo) || !validSecret(secret) || !validProject(project)) return false;
    const existing = this.settings;
    if (existing?.repo === repo && existing.secret === secret && existing.project === project) return true;
    if (existing && !replaceConnection) throw this.#fail("link-replaces-connection", { kind: "input" });
    this.stop();
    this.#resetState();
    this.#save({ repo, project, secret, token: existing?.repo === repo ? existing.token : null });
    return true;
  }

  /**
   * Restore the key and repository from a recovery record (src/recovery.js), with no link. A record
   * carries the key, so the "repository already holds data" refusal does not apply. Keeps an existing
   * token for the same repository; otherwise a new token is asked for.
   *
   * Refuses (code "record-replaces-connection") when this device is already set up with a different
   * repository, project or key, unless replaceConnection is true. A record is for a device that has lost
   * its connection; on one that is syncing, restoring is usually a mistake (an old record, the wrong
   * button) and would switch it to another key at once. The deliberate case is a device whose key is
   * wrong (status key-mismatch or this-device-key advises restoring): the app asks the user, then passes
   * replaceConnection. Found by the Squirrel Tracks swap, 2026-12-16.
   */
  joinFromRecord(record, { replaceConnection = false } = {}) {
    let parsed;
    try {
      parsed = parseRecoveryRecord(record); // R9, R10: unknown or contradictory records are never used
    } catch (error) {
      // SPEC.md §12: unsupported for a schema or format version we do not know (R9), invalid for the rest.
      throw this.#fail(error.code === "record-unsupported" ? "record-unsupported" : "record-invalid", { kind: "input" });
    }
    // The appId is part of the key, so another app's record could never read this app's files.
    if (parsed.app !== this.appId) throw this.#fail("record-wrong-app", { kind: "input" });
    const existing = this.settings;
    const sameConnection =
      existing?.repo === parsed.repo && existing.project === parsed.project && existing.secret === parsed.secret;
    if (existing && !sameConnection && !replaceConnection) throw this.#fail("record-replaces-connection", { kind: "input" });
    const params = { repo: parsed.repo, project: parsed.project, secret: parsed.secret };
    // replaceConnection is passed on: the refusal above has already decided, with the record's own code.
    if (!this.joinFromLink(`#${new URLSearchParams(params)}`, { replaceConnection })) throw this.#fail("record-invalid", { kind: "input" });
    // joinFromLink stops sync when the key changes; resume if we still have a token.
    if (this.isConfigured()) this.start();
    return true;
  }

  /** Forget the repository, key and token on this device. Data, device id and counters stay. */
  disconnect() {
    this.stop();
    this.#resetState();
    this.#storage.removeItem(this.#keys.connection);
    this.#notify();
  }

  #resetState() {
    this.#rateLimitedUntil = 0;
    this.#rateLimitsInARow = 0;
    this.#etag = null;
    this.#ownSha = null;
    this.#known.clear();
    this.#unreadable.clear();
    this.#newer.clear();
    this.#skipped.clear();
    this.#rollbacks.clear();
    this.#replaceOwn = false;
    this.#error = null;
    this.lastSuccess = null;
    this.lastPull = null;
    this.lastPush = null;
    this.lastLocalChange = null;
    // #dirty stays: only a successful write clears it. Forgetting what was read from a repository publishes nothing.
  }

  #savedDirty() {
    try {
      return this.#storage.getItem(this.#keys.unpublishedChanges) === "true";
    } catch {
      return false;
    }
  }

  /** Record whether there are changes not yet written, and save it. */
  #setDirty(dirty) {
    this.#dirty = dirty;
    try {
      // Written every time, not only on a change: another tab of this device may have removed the key.
      if (dirty) this.#storage.setItem(this.#keys.unpublishedChanges, "true");
      else this.#storage.removeItem(this.#keys.unpublishedChanges);
    } catch {
      // A full or blocked store must not throw into the app's own edit; only a restart would forget.
    }
  }

  // ── Encryption (format v2, src/format.js) ────────────────────────────────

  async #sealSnapshot(state, counter) {
    const { secret, project, deviceId } = this.settings;
    return format.seal({
      secret,
      appId: this.appId,
      project,
      deviceId,
      counter,
      plaintext: state,
      iv: this.#randomBytes(format.IV_BYTES),
      subtle: this.#subtle,
    });
  }

  /** Open a snapshot by its file name. Returns format.open's { outcome, counter?, plaintext? }. */
  async #openSnapshot(name, bytes) {
    const { secret, project } = this.settings;
    return format.open({
      secret,
      appId: this.appId,
      project,
      deviceId: name.slice(0, 16), // the AAD binds the file to the device it is named for
      file: bytes,
      subtle: this.#subtle,
    });
  }

  // ── Counters (SPEC.md §5, R11-R12) ───────────────────────────────────────
  // R12: a reader "remembers the highest counter it has seen for each deviceId", including this device's own
  // writes. Kept per (repository, project), for every one this device has used: a counter from another
  // dataset means nothing here, and moving to another repository and back must not forget the first one's
  // counters (which would miss a rollback there). Best effort, as the spec says: clearing storage forgets
  // them, which can miss a rollback but never invents one.
  //
  // Stored as { datasets: [{ repo, project, highest: { <deviceId>: counter } }] }. Before 2026-12-16 it held
  // one dataset, { dataset: "[repo,project]", highest }; that is still read, so an app that used it keeps
  // its counters.

  #counterStore() {
    try {
      const saved = JSON.parse(this.#storage.getItem(this.#keys.highestCounters));
      if (Array.isArray(saved?.datasets)) return saved.datasets.filter((d) => d && typeof d.highest === "object" && d.highest);
      if (typeof saved?.dataset === "string" && saved.highest && typeof saved.highest === "object") {
        const [repo, project] = JSON.parse(saved.dataset);
        return [{ repo, project, highest: saved.highest }];
      }
    } catch {
      // unreadable: start again, which can only miss a rollback, never cause a false one
    }
    return [];
  }

  #highestCounters() {
    const { repo, project } = this.settings;
    return this.#counterStore().find((d) => d.repo === repo && d.project === project)?.highest ?? {};
  }

  /** Record a counter read or written for a device. { rollback: true } when it is below the highest one. */
  #recordCounter(deviceId, counter) {
    const { repo, project } = this.settings;
    const datasets = this.#counterStore();
    let entry = datasets.find((d) => d.repo === repo && d.project === project);
    const before = Number.isSafeInteger(entry?.highest[deviceId]) ? entry.highest[deviceId] : 0;
    if (counter < before) return { rollback: true }; // R12: report it, and never lower the remembered value
    if (counter > before) {
      if (!entry) datasets.push((entry = { repo, project, highest: {} }));
      entry.highest[deviceId] = counter;
      this.#storage.setItem(this.#keys.highestCounters, JSON.stringify({ datasets }));
    }
    return { rollback: false }; // an equal counter is not a rollback: two tabs can write the same value
  }

  // ── Syncing ──────────────────────────────────────────────────────────────

  /** Read other devices' files and merge them into the document. True if anything changed. */
  async #pull() {
    const { deviceId } = this.settings;
    const ownName = `${deviceId}.bin`;
    const transport = this.#transport();
    const listing = await transport.list(this.dir, { etag: this.#etag });
    if (listing.unchanged) return false;
    // The ETag is kept only once every file has been downloaded and merged (after the loop below). Stored here, a
    // failed download would leave it behind, the next listing would answer "unchanged", and the file would not be
    // tried again until some other device wrote.
    const files = snapshotsOf(listing.files);
    const own = files.find((file) => file.name === ownName);
    this.#ownSha = own?.sha || null;
    if (!own) this.#setDirty(true); // we have published nothing yet

    let changed = false;
    this.#unreadable.clear();
    this.#newer.clear();
    const present = new Set(files.map((file) => file.name));
    for (const name of this.#rollbacks) if (!present.has(name)) this.#rollbacks.delete(name);
    for (const file of files) {
      if (this.#known.get(file.name) === file.sha) continue;
      const skip = this.#skipped.get(file.name);
      if (skip?.sha === file.sha) {
        // Already found unusable at this version of the file: report it, don't refetch it.
        if (skip.kind === "newer") this.#newer.add(file.name);
        else this.#unreadable.set(file.name, skip.kind);
        continue;
      }
      // read() takes the listing entry and downloads by its sha, never by path: GitHub's contents API serves
      // a file with no zero byte converted to UTF-8, which turned small snapshots into "wrong-key" or "newer"
      // (docs/design-notes.md §20). A host that changes bytes shows as an error from read(), not as an outcome.
      const result = await this.#openSnapshot(file.name, await transport.read(this.dir, file));
      if (result.outcome !== "ok") {
        // newer: never read as ours, never overwritten. The others: kept and reported (R3).
        if (result.outcome === "newer") this.#newer.add(file.name);
        else this.#unreadable.set(file.name, result.outcome);
        this.#skipped.set(file.name, { sha: file.sha, kind: result.outcome });
        continue;
      }
      this.#skipped.delete(file.name);
      if (this.#recordCounter(file.name.slice(0, 16), result.counter).rollback) {
        this.#rollbacks.add(file.name);
        // R12: our own file went back; publishing again with a higher counter repairs it.
        if (file.name === ownName) this.#setDirty(true);
      } else {
        this.#rollbacks.delete(file.name);
      }
      // Merging even a rolled-back state is harmless: the merge is idempotent (SPEC.md §1).
      try {
        await this.#state.merge(result.plaintext);
      } catch (error) {
        if (!isStateFromNewerApp(error)) throw error;
        // The state is from a newer version of the app: handle the file as one of a newer format version (R3).
        // Skip it without merging, remember it by sha so it is not downloaded again, never overwrite it if it is
        // ours, and carry on with the other files and with our own write. The app update that can read it
        // restarts this device, which forgets the skip.
        this.#newer.add(file.name);
        this.#skipped.set(file.name, { sha: file.sha, kind: "newer" });
        continue;
      }
      this.#known.set(file.name, file.sha);
      changed = true;
    }
    this.#etag = listing.etag; // null when nothing is published yet
    // We never overwrite our own file silently: if we cannot read it, it may hold data nothing else
    // has (R3). Publishing is held back until the user confirms with replaceOwnFile().
    if (this.#replaceOwn && this.#unreadable.delete(ownName)) this.#setDirty(true);
    this.lastPull = this.#now();
    return changed;
  }

  /**
   * R13: this device has no file of its own yet, has read no other device's file, and another file failed
   * the key check. Its key is probably wrong (a mistyped link): writing would leave a file no other device
   * can read, which stays until deleted by hand. Found by the Squirrel Tracks swap, 2026-12-16. status()
   * already reports this-device-key in this state, because this device has no readable file of its own.
   */
  #keyInDoubt() {
    // A device that created its secret is R7's case: its first write re-lists and reports repo-has-data.
    if (this.#ownSha || this.settings.newSecretUnwritten) return false;
    const ownName = `${this.settings.deviceId}.bin`;
    const othersRead = [...this.#known.keys()].some((name) => name !== ownName);
    const othersWrongKey = [...this.#unreadable].some(([name, outcome]) => name !== ownName && outcome === "wrong-key");
    return othersWrongKey && !othersRead;
  }

  /** Our own published file exists but cannot be used: { reason: outcome } or null. */
  ownFileProblem() {
    const name = `${this.settings?.deviceId}.bin`;
    if (this.#newer.has(name)) return { reason: "newer" };
    const outcome = this.#unreadable.get(name);
    return outcome ? { reason: outcome } : null;
  }

  /**
   * The user's explicit choice to publish over our own unreadable file (R3). Whatever it holds is lost
   * from the repository (this device's data is not). Never for a newer-version file.
   */
  async replaceOwnFile() {
    const reason = this.ownFileProblem()?.reason;
    if (!UNREADABLE.has(reason)) return;
    this.#replaceOwn = true;
    this.#unreadable.delete(`${this.settings.deviceId}.bin`);
    this.#setDirty(true);
    // If a round is already running, it is queued and needs the flag; otherwise this round is the one
    // the user confirmed, so the flag must not outlive it (even when the push fails).
    const queued = this.#busy;
    await this.sync();
    if (!queued) this.#replaceOwn = false;
  }

  /**
   * False when what this device has read forbids a write (R3, R13): its own file is unreadable or newer, or its
   * key is in doubt. A round checks it before pushing, and the R4 retry checks it again, because the pull between
   * the conflict and the retry can change the answer.
   */
  #mayWrite() {
    return !this.ownFileProblem() && !this.#keyInDoubt();
  }

  /** The app's whole state as bytes. A state that answers anything else is the app's bug, and says so. */
  async #encodeState() {
    const bytes = await this.#state.encode();
    if (!(bytes instanceof Uint8Array)) throw new Error("state.encode() must resolve to a Uint8Array.");
    return bytes;
  }

  /** Publish this device's full state to its own file. */
  async #push() {
    const settings = this.settings;
    const { deviceId } = settings;
    const name = `${deviceId}.bin`;
    const transport = this.#transport();
    // R7: a device that created its secret lists again right before its first write, and stops if
    // another device has published meanwhile. It narrows the race; R6 is the real guard.
    if (settings.newSecretUnwritten && !this.#ownSha) {
      const { files } = await transport.list(this.dir);
      const others = snapshotsOf(files).filter((file) => file.name !== name);
      if (others.length) throw this.#fail("repo-has-data");
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const changesBefore = this.#changeCount;
      // R11: one more than the highest counter written or read from our own file (read in pull()).
      const counter = (this.#highestCounters()[deviceId] ?? 0) + 1;
      const content = await this.#sealSnapshot(await this.#encodeState(), counter);
      let written;
      try {
        written = await transport.write(this.dir, name, content, {
          sha: this.#ownSha, // omitted only when this device has no file yet (SPEC.md §6)
          message: `Sync from device ${deviceId.slice(0, 8)}`,
        });
      } catch (error) {
        // R4: our idea of the file's version was stale (another tab of this device wrote it). Merge
        // what is there, then try once more; a second failure ends the round.
        if (error.code === "conflict" && attempt === 0) {
          this.#etag = null;
          await this.#pull();
          // That pull can show our own file is now newer or unreadable (R3): never overwrite it. Stop without
          // writing; the status says why, and the change stays pending.
          if (!this.#mayWrite()) return;
          continue;
        }
        throw error;
      }
      this.#ownSha = written.sha;
      this.#known.set(name, this.#ownSha);
      this.#recordCounter(deviceId, counter);
      this.#rollbacks.delete(name);
      if (settings.newSecretUnwritten) this.#save({ ...this.settings, newSecretUnwritten: false });
      if (this.#changeCount === changesBefore) this.#setDirty(false); // edits made while writing still need a write
      this.#replaceOwn = false;
      this.lastPush = this.#now();
      return;
    }
  }

  /** One round: merge what others published, then publish our changes if there are any (R8). */
  async sync() {
    if (!this.isConfigured()) return;
    // Held off by a rate limit: send nothing until the time is up (the status keeps saying `rate-limited`).
    if (this.#now().getTime() < this.#rateLimitedUntil) return;
    if (this.#busy) {
      this.#again = true;
      return;
    }
    this.#busy = true;
    this.#notify();
    try {
      await this.#pull();
      if (this.#dirty && this.#mayWrite()) await this.#push();
      this.#error = null;
      this.#rateLimitsInARow = 0;
      this.#rateLimitedUntil = 0;
      this.lastSuccess = this.#now();
    } catch (error) {
      this.#error = error instanceof RepoSyncError ? error : this.#fail("unexpected", {}, { detail: String(error) });
      if (this.#error.code === "rate-limited") this.#holdOff(this.#error);
    } finally {
      this.#busy = false;
      this.lastAttempt = this.#now();
      this.#notify();
      if (this.#again) {
        this.#again = false;
        this.#schedulePush(0);
      }
    }
  }

  /** After a rate limit: the longer of what the host said and nothing, or a doubling default when it said nothing. */
  #holdOff(error) {
    this.#rateLimitsInARow++;
    // SPEC.md §6, Errors: the time the host gave; else the unstated wait, doubling for each rate limit in a row up to
    // its cap. No wait is under a second or over the overall cap. Values: shared/timings.json.
    const doubled = RATE_LIMIT_UNSTATED_WAIT_MS * 2 ** (this.#rateLimitsInARow - 1);
    const wait = error.retryAfterMs ?? Math.min(doubled, RATE_LIMIT_UNSTATED_WAIT_CAP_MS);
    this.#rateLimitedUntil = this.#now().getTime() + Math.min(Math.max(wait, 1000), RATE_LIMIT_WAIT_CAP_MS);
  }

  #schedulePush(delay = RepoSync.PUSH_DELAY_MS) {
    if (!this.#backgroundSync) return;
    clearTimeout(this.#pushTimer);
    this.#pushTimer = setTimeout(() => this.sync(), delay);
  }

  /** Begin syncing in the background. Resolves when the first round finishes. */
  start() {
    if (!this.isConfigured() || this.#running) return null;
    this.#running = true;
    // The state says when the app changed it, and never after a merge from the repository (R8): a merge that
    // announced itself would be published back, and two devices would write at each other for ever.
    this.#unsubscribeState = this.#state.subscribe(() => {
      this.#changeCount++;
      this.#setDirty(true);
      this.lastLocalChange = this.#now();
      this.#schedulePush();
    });
    if (this.#backgroundSync) {
      const wake = () => {
        if (!this.#isHidden()) this.sync();
      };
      this.#interval = setInterval(wake, RepoSync.POLL_MS);
      // Pull when the page becomes visible or the network returns (SPEC.md §6, Round). The app
      // supplies the hooks; see browserHooks() in src/browser.js.
      this.#unsubscribeWake = this.#subscribeToWake ? this.#subscribeToWake(wake) : null;
    }
    return this.sync();
  }

  stop() {
    if (!this.#running) return;
    this.#running = false;
    this.#unsubscribeState?.();
    this.#unsubscribeState = null;
    clearTimeout(this.#pushTimer);
    clearInterval(this.#interval);
    this.#unsubscribeWake?.();
    this.#unsubscribeWake = null;
  }

  // ── Read-only views for an app's UI ────────────────────────────────────

  /** True while background syncing is on (between start() and stop()). */
  isRunning() {
    return this.#running;
  }

  /** True when this device has local changes it has not yet written to its own file. */
  get hasUnpublishedChanges() {
    return this.#dirty;
  }

  /** The files the last round could not use: [{ name, outcome }], outcome one of SPEC.md §5's (not "ok"). */
  unusableFiles() {
    return [
      ...[...this.#unreadable].map(([name, outcome]) => ({ name, outcome })),
      ...[...this.#newer].map((name) => ({ name, outcome: "newer" })),
    ].sort((a, b) => a.name.localeCompare(b.name));
  }

  // ── Status ───────────────────────────────────────────────────────────────

  /**
   * { state, code, message }. state is one of: not-set-up, needs-token, syncing, ok (this device's last round
   * worked; it does not claim every device agrees), offline, error, needs-app-update, own-file-unreadable (with
   * canReplace) or rollback. code names the message, so an
   * app can show its own text.
   */
  status() {
    const settings = this.settings;
    // names: the files a file-related code is about (up to 3), so an app can show them in its own words.
    const say = (state, code, extra = {}, details = {}) => ({
      state,
      code,
      message: this.#text(code, details),
      ...extra,
      ...(details.names ? { names: details.names } : {}),
    });
    if (!settings) return { state: "not-set-up", code: "not-set-up", message: "" };
    if (!settings.token) return say("needs-token", "needs-token");
    if (this.#error)
      return {
        state: this.#error.kind === "network" ? "offline" : "error",
        code: this.#error.code,
        message: this.#error.message,
        // When a rate limit lifts: the device sends nothing before then. A Date, as the other times are.
        ...(this.#error.code === "rate-limited" && this.#rateLimitedUntil ? { retryAt: new Date(this.#rateLimitedUntil) } : {}),
      };
    const ownName = `${settings.deviceId}.bin`;
    const own = this.ownFileProblem();
    if (own?.reason === "newer") return say("needs-app-update", "own-file-newer");
    if (own) {
      if (own.reason === "damaged") return say("own-file-unreadable", "own-file-damaged", { canReplace: true });
      if (own.reason === "malformed") return say("own-file-unreadable", "own-file-malformed", { canReplace: true });
      // wrong-key: do other devices' files read with this key? If so the key is right and only our
      // old file is stale; if none do and some fail the key check, this device's key is the wrong one.
      const othersRead = [...this.#known.keys()].some((name) => name !== ownName);
      const othersWrongKey = [...this.#unreadable].some(([name, outcome]) => name !== ownName && outcome === "wrong-key");
      if (othersWrongKey && !othersRead) return say("own-file-unreadable", "key-mismatch", { canReplace: false });
      return say("own-file-unreadable", othersRead ? "own-file-old-key" : "own-file-unchecked", { canReplace: true });
    }
    if (this.#newer.size) return say("needs-app-update", "newer-file");
    if (this.#unreadable.size) {
      const of = (outcome) => [...this.#unreadable].filter(([, o]) => o === outcome).map(([name]) => name).sort();
      const wrongKey = of("wrong-key");
      if (wrongKey.length) {
        const names = { names: wrongKey.slice(0, 3) };
        // Without a readable file of its own, this device has nothing that agrees with its key.
        const ownReadable = Boolean(this.#ownSha) && !this.#unreadable.has(ownName);
        if (!ownReadable) return say("error", "this-device-key", {}, names);
        // Our own file reads, so the keys differ, but that alone cannot say which device is wrong: with two
        // devices, the right one and the wrong one see exactly this. Only when another device's file also
        // reads does this key agree with someone, which makes the odd one out the likely culprit.
        const othersRead = [...this.#known.keys()].some((name) => name !== ownName);
        return say("error", othersRead ? "other-device-key" : "keys-differ", {}, names);
      }
      const damaged = of("damaged");
      if (damaged.length) return say("error", "damaged-file", {}, { names: damaged.slice(0, 3) });
      return say("error", "malformed-file", {}, { names: of("malformed").slice(0, 3) });
    }
    if (this.#rollbacks.size) return say("rollback", "rollback", {}, { names: [...this.#rollbacks].sort().slice(0, 3) });
    if (this.#busy || !this.lastSuccess) return say("syncing", "syncing");
    return say("ok", "ok");
  }

  onChange(listener) {
    this.#listeners.push(listener);
  }

  #notify() {
    this.#listeners.forEach((listener) => listener());
  }
}
