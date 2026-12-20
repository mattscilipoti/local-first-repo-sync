/**
 * GitHubTransport: GitHub's REST API behind the operations the format needs (SPEC.md §6): the contents API
 * to list, write and remove, and the git blobs API to download (see read() for why).
 *
 * A transport knows nothing about keys, devices or merging: it lists, reads, writes and removes files
 * in a directory, and normalises the host's errors into RepoSyncError codes. Another host gets its own
 * transport with the same methods, after its own checks (SPEC.md §6) and the contract test in
 * test/transport-contract.test.mjs.
 *
 * Moved out of RepoSync and the devices CLI (step 3 of docs/extraction-plan.md); the HTTP calls,
 * headers and status handling are the ones Squirrel Tracks used at commit 3301357, except the download.
 */
import { RepoSyncError, textFor } from "../errors.js";

function base64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function fromBase64(text) {
  const binary = atob(String(text).replace(/\s/g, "")); // GitHub wraps base64 at 60 characters
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** git's object id for a blob: SHA-1 of "blob <size>\0" followed by the bytes. */
export async function gitBlobSha(bytes, subtle = globalThis.crypto.subtle) {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(header.length + bytes.length);
  all.set(header);
  all.set(bytes, header.length);
  const digest = new Uint8Array(await subtle.digest("SHA-1", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * GitHub's two rate limits answer alike (docs.github.com, "Rate limits for the REST API"): 403 or 429, and then
 * either `X-RateLimit-Remaining: 0` (the primary limit, with `X-RateLimit-Reset`) or a `Retry-After` header (the
 * secondary limit, which sets no Remaining of 0). A 429 is only ever a rate limit. A 403 with neither header is a
 * missing permission, so it stays "forbidden".
 */
function isRateLimit(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  return response.headers.get("X-RateLimit-Remaining") === "0" || response.headers.has("Retry-After");
}

/** How long GitHub said to wait, in milliseconds: `Retry-After` first, else the primary limit's reset time; null if neither. */
function waitFor(response) {
  const retryAfter = response.headers.get("Retry-After");
  if (retryAfter !== null) {
    const seconds = /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : (Date.parse(retryAfter) - Date.now()) / 1000;
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  }
  const reset = Number(response.headers.get("X-RateLimit-Reset"));
  if (response.headers.get("X-RateLimit-Reset") !== null && Number.isFinite(reset)) return Math.max(0, reset * 1000 - Date.now());
  return null;
}

export class GitHubTransport {
  static host = "github";

  /**
   * repo: "owner/name". token: a fine-grained token limited to that repository with "Contents: Read
   * and write"; it is only ever sent to api.github.com. text: (code, details) => message, from the app.
   */
  constructor({ repo, token, fetch = (...args) => globalThis.fetch(...args), text = textFor() }) {
    this.repo = repo;
    this.token = token;
    this.fetch = fetch;
    this.text = text;
  }

  async request(method, path, { body, etag } = {}) {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (etag) headers["If-None-Match"] = etag;
    if (body) headers["Content-Type"] = "application/json";
    try {
      return await this.fetch(`https://api.github.com${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store", // a cached listing would hide other devices' writes
      });
    } catch {
      throw this.fail("network", { kind: "network" });
    }
  }

  fail(code, options = {}, details = {}) {
    return new RepoSyncError(code, this.text(code, details), options);
  }

  /**
   * SPEC.md §6, Errors: 401 token rejected, 403 or 429 rate limit, 403 otherwise missing permission, 404 missing or
   * no access. A rate-limit error carries `retryAfterMs` when GitHub said how long to wait.
   */
  errorFor(response, action) {
    const status = response.status;
    let code = "host-error";
    if (status === 401) code = "token-rejected";
    else if (isRateLimit(response)) code = "rate-limited";
    else if (status === 403) code = "forbidden";
    else if (status === 404) code = "not-found";
    return this.fail(code, { status, retryAfterMs: code === "rate-limited" ? waitFor(response) : null }, { status, action });
  }

  contents(path, ref) {
    return `/repos/${this.repo}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`;
  }

  /** Check the repository and token. Refuses a token that cannot write. Resolves to { private }. */
  async verify() {
    const response = await this.request("GET", `/repos/${this.repo}`);
    if (!response.ok) throw this.errorFor(response, "check the repository");
    const info = await response.json();
    if (info.permissions && info.permissions.push === false) throw this.fail("read-only-token");
    return { private: info.private !== false };
  }

  /**
   * The files in a directory: { files: [{ name, sha, size }], etag }, with files [] when the directory
   * does not exist (nothing published yet). Given the etag of the last listing, resolves to
   * { unchanged: true } if nothing changed, without downloading the list. ref reads the directory as of
   * a commit (history); a listing at a ref is never conditional.
   */
  async list(dir, { etag, ref } = {}) {
    const response = await this.request("GET", this.contents(dir, ref), { etag: ref ? undefined : etag });
    if (response.status === 304) return { unchanged: true };
    // 404 is also GitHub's answer for a repository with no commits ("This repository is empty"): nothing
    // published yet, the same as a missing folder. The first write creates the first commit.
    if (response.status === 404) return { files: [], etag: null };
    if (!response.ok) throw this.errorFor(response, "list the synced files");
    const files = (await response.json())
      .filter((entry) => entry.type === "file")
      .map(({ name, sha, size }) => ({ name, sha, size }));
    return { files, etag: response.headers.get("ETag") };
  }

  /**
   * A file's bytes. file is an entry from list() ({ name, sha }), at any ref: a sha names exact bytes, so
   * a read needs no ref.
   *
   * Not through the contents API: on 2026-12-15 test/real-github.test.mjs found that it guesses a text
   * encoding for a file with no zero byte, and serves it converted to UTF-8, in both its raw and its JSON
   * forms. A 43-byte snapshot came back as 60 bytes (0x96 as e2 80 93, Windows-1252's en dash). An
   * encrypted file of a few dozen bytes has no zero byte most of the time, so small states were read as
   * wrong-key, newer or damaged. The git blobs API serves the stored blob as base64. The full account, and
   * the scripts that found it, are in docs/design-notes.md §20.
   */
  async read(dir, { name, sha }) {
    const response = await this.request("GET", `/repos/${this.repo}/git/blobs/${sha}`);
    if (!response.ok) throw this.errorFor(response, "download a synced file");
    const blob = await response.json();
    if (blob.encoding !== "base64") throw this.fail("unexpected", {}, { detail: `blob encoding ${blob.encoding}` });
    const bytes = fromBase64(blob.content);
    // The sha is git's hash of the bytes, so check it: if the host ever changes bytes again, that shows
    // as an error here, not as a file that looks damaged or written under another key.
    if ((await gitBlobSha(bytes)) !== sha) throw this.fail("unexpected", {}, { detail: `${dir}/${name} did not match its sha` });
    return bytes;
  }

  /**
   * Create a file (no sha) or replace it (its current sha). Resolves to { sha } of the new version. A
   * stale sha, or a missing one for a file that exists, throws code "conflict": the caller merges what
   * is there and retries once (R4).
   */
  async write(dir, name, bytes, { sha, message }) {
    const body = { message, content: base64(bytes) };
    if (sha) body.sha = sha;
    const response = await this.request("PUT", this.contents(`${dir}/${name}`), { body });
    if (response.ok) return { sha: (await response.json()).content.sha };
    if (response.status === 409 || response.status === 422) throw this.fail("conflict", { status: response.status });
    throw this.errorFor(response, "save your data");
  }

  /** Delete a file at its current sha. */
  async remove(dir, name, { sha, message }) {
    const response = await this.request("DELETE", this.contents(`${dir}/${name}`), { body: { message, sha } });
    if (!response.ok) throw this.errorFor(response, `delete ${name}`);
  }

  // ── History (optional for a transport; without it there is no "restore as of") ──

  /** The sha of the last commit at or before a date, or null if there is none. */
  async commitAt(date) {
    const response = await this.request(
      "GET",
      `/repos/${this.repo}/commits?until=${encodeURIComponent(date.toISOString())}&per_page=1`,
    );
    // A repository with no commits yet answers 409 ("Git Repository is empty"), not an empty list. That is
    // the plain answer "no commit at or before that date", not an error.
    if (response.status === 409) return null;
    if (!response.ok) throw this.errorFor(response, "look up that date");
    return (await response.json())[0]?.sha ?? null;
  }

  /**
   * When a file last changed (ISO 8601), or null if that cannot be found. Only informational, so any
   * refusal, including 409 from a repository with no commits, is null.
   */
  async lastChanged(dir, name) {
    const response = await this.request(
      "GET",
      `/repos/${this.repo}/commits?path=${encodeURIComponent(`${dir}/${name}`)}&per_page=1`,
    );
    if (!response.ok) return null;
    return (await response.json())[0]?.commit?.committer?.date || null;
  }
}
