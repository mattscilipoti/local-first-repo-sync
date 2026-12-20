// An in-memory stand-in for the slice of GitHub's REST API that RepoSync and the CLI use.
// It works at the `fetch` level on purpose, so tests exercise the real HTTP paths, headers and status
// handling. Exported as `local-first-repo-sync/testing` so each app's acceptance tests can use it too.
//
// Ported from Squirrel Tracks' scripts/fake-github.cjs (commit 3301357). Changed: it serves any number
// of devices directories in one repository, so two apps sharing a repository can be tested (SPEC.md §9
// item 7). `files` is still the map for the directory named in the constructor.

import { gitBlobSha } from "../transports/github.js";

export const TOKEN = "github_pat_" + "a".repeat(30);
export const REPO = "me/sync-data";

const isDevicesDir = (path) => path === "devices" || path.endsWith("/devices");

// A file's sha is always git's hash of its bytes, as on GitHub, whatever a test stored in its sha field.
// Tests plant files with labels such as "tampered"; the label is ignored, so a planted file still has the
// sha a real host would give it, and GitHubTransport's check of downloads against shas still holds.
const shaOf = (file) => gitBlobSha(file.bytes);

/**
 * What GitHub's contents API serves for a file (observed 2026-12-15, see GitHubTransport.read): a file
 * with no zero byte is taken for Windows-1252 text and converted to UTF-8. Modelled so that downloading
 * through the contents API again would fail the ordinary tests, not only the real-GitHub one.
 */
function asContentsApiServesIt(bytes) {
  if (bytes.includes(0)) return bytes;
  return new TextEncoder().encode(new TextDecoder("windows-1252").decode(bytes));
}

/** Base64 wrapped at 60 characters, as GitHub sends it. */
function wrap60(bytes) {
  return (Buffer.from(bytes).toString("base64").match(/.{1,60}/g) ?? [""]).join("\n");
}

export class FakeGitHub {
  /**
   * noCommits: the repository starts with no commits at all, as one just created on GitHub without a
   * README. GitHub calls that "empty"; the name here is precise because a repository whose files were all
   * deleted has no files but still has commits, and answers differently. Until the first write, the
   * fake answers as GitHub does for such a repository (checked by test/real-github.test.mjs).
   */
  constructor({ repo = REPO, isPrivate = true, push = true, project = "test-app", noCommits = false } = {}) {
    Object.assign(this, { repo, isPrivate, push, noCommits, version: 0, shas: 0 });
    this.dirs = new Map(); // devices directory -> Map(file name -> { sha, bytes, date })
    this.dir = project ? `${project}/devices` : "devices";
    this.token = TOKEN;
    this.calls = [];
    this.history = []; // one entry per commit: { sha, date, dirs } (as of that commit)
    this.now = () => new Date();
    this.offline = false;
    this.rateLimited = false;
    this.fetch = this.fetch.bind(this);
  }

  /** The files of one devices directory (created empty on first use). */
  folder(dir) {
    if (!this.dirs.has(dir)) this.dirs.set(dir, new Map());
    return this.dirs.get(dir);
  }

  /** No commit has been made yet in a repository created with noCommits. */
  get hasNoCommits() {
    return this.noCommits && this.history.length === 0;
  }

  get files() {
    return this.folder(this.dir);
  }

  json(status, body, headers = {}) {
    return new Response(JSON.stringify(body), { status, headers });
  }

  async fetch(url, init = {}) {
    if (this.offline) throw new TypeError("network down");
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = init.method || "GET";
    const headers = init.headers || {};
    // download: a file's bytes were fetched (by blob sha, as GitHubTransport.read does).
    this.calls.push({ method, path, etag: headers["If-None-Match"], download: method === "GET" && /\/git\/blobs\//.test(path) });
    if (headers.Authorization !== `Bearer ${this.token}`) return this.json(401, {});
    // true: the primary limit, 403 with Remaining 0 and no time given. Or { status, headers } for another shape, such
    // as a secondary limit: { status: 429, headers: { "Retry-After": "120" } }.
    if (this.rateLimited) {
      const { status = 403, headers: extra = { "X-RateLimit-Remaining": "0" } } = this.rateLimited === true ? {} : this.rateLimited;
      return this.json(status, {}, extra);
    }
    if (path === `/repos/${this.repo}`) return this.json(200, { private: this.isPrivate, permissions: { push: this.push } });
    // A repository with no commits: the commits and git data APIs answer 409, the contents API 404.
    if (this.hasNoCommits && (path === `/repos/${this.repo}/commits` || path.startsWith(`/repos/${this.repo}/git/`)))
      return this.json(409, { message: "Git Repository is empty." });
    if (this.hasNoCommits && path.startsWith(`/repos/${this.repo}/contents/`) && method === "GET")
      return this.json(404, { message: "This repository is empty." });
    if (path === `/repos/${this.repo}/commits` && parsed.searchParams.has("until")) {
      const until = new Date(parsed.searchParams.get("until"));
      const commit = [...this.history].reverse().find((c) => new Date(c.date) <= until);
      return this.json(200, commit ? [{ sha: commit.sha }] : []);
    }
    if (path === `/repos/${this.repo}/commits`) {
      const filePath = String(parsed.searchParams.get("path"));
      const at = filePath.lastIndexOf("/");
      const file = this.dirs.get(filePath.slice(0, at))?.get(filePath.slice(at + 1));
      return this.json(200, file ? [{ commit: { committer: { date: file.date } } }] : []);
    }
    const blob = path.match(new RegExp(`^/repos/${this.repo}/git/blobs/([0-9a-f]{40})$`));
    if (blob && method === "GET") {
      // Blobs are found by content, in the current files or any earlier commit.
      for (const dirMap of [...this.dirs.values(), ...this.history.flatMap((c) => [...c.dirs.values()])])
        for (const file of dirMap.values())
          if ((await shaOf(file)) === blob[1])
            return this.json(200, { sha: blob[1], size: file.bytes.length, encoding: "base64", content: wrap60(file.bytes) });
      return this.json(404, { message: "Not Found" });
    }
    const prefix = `/repos/${this.repo}/contents/`;
    if (!path.startsWith(prefix)) return this.json(404, {});
    const rest = decodeURIComponent(path.slice(prefix.length));
    const ref = parsed.searchParams.get("ref");
    let dirs = this.dirs;
    if (ref) {
      const commit = this.history.find((c) => c.sha === ref);
      if (!commit) return this.json(404, { message: "No commit found for the ref" });
      dirs = commit.dirs;
    }
    if (isDevicesDir(rest) && method === "GET") {
      const files = dirs.get(rest);
      if (!files?.size) return this.json(404, { message: "Not Found" });
      const etag = `"v${this.version}"`;
      if (!ref && headers["If-None-Match"] === etag) return new Response(null, { status: 304 });
      const list = [];
      for (const [name, file] of files) list.push({ name, type: "file", sha: await shaOf(file), size: file.bytes.length });
      return this.json(200, list, { ETag: etag });
    }
    const at = rest.lastIndexOf("/");
    const dir = rest.slice(0, at);
    const name = rest.slice(at + 1);
    if (!isDevicesDir(dir)) return this.json(404, {});
    const live = this.folder(dir);
    const file = (method === "GET" ? dirs.get(dir) : live)?.get(name);
    if (method === "GET")
      return file ? new Response(asContentsApiServesIt(file.bytes), { status: 200 }) : this.json(404, { message: "Not Found" });
    if (method === "PUT") {
      const body = JSON.parse(init.body);
      if (file && body.sha !== (await shaOf(file))) return this.json(409, { message: "sha mismatch" });
      if (!file && body.sha) return this.json(422, { message: "sha not needed" });
      const bytes = Buffer.from(body.content, "base64");
      const sha = await gitBlobSha(bytes);
      live.set(name, { sha, bytes, date: this.now().toISOString() });
      this.version++;
      this.commit();
      return this.json(file ? 200 : 201, { content: { sha } });
    }
    if (method === "DELETE") {
      const body = JSON.parse(init.body);
      if (!file) return this.json(404, { message: "Not Found" });
      if (body.sha !== (await shaOf(file))) return this.json(409, { message: "sha mismatch" });
      live.delete(name);
      this.version++;
      return this.json(200, { commit: { sha: this.commit() } });
    }
    return this.json(404, {});
  }

  /** Record the current files as a commit (what a later ?ref= read sees). */
  commit() {
    const sha = `commit${++this.shas}`;
    const dirs = new Map([...this.dirs].map(([dir, files]) => [dir, new Map(files)]));
    this.history.push({ sha, date: this.now().toISOString(), dirs });
    return sha;
  }

  count(method, pattern) {
    return this.calls.filter((c) => c.method === method && pattern.test(c.path)).length;
  }
}
