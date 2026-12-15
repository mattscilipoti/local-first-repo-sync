// An in-memory stand-in for the slice of GitHub's REST API that RepoSync and the CLI use.
// It works at the `fetch` level on purpose, so tests exercise the real HTTP paths, headers and status
// handling. Exported as `local-first-repo-sync/testing` so each app's acceptance tests can use it too.
//
// Ported from Squirrel Tracks' scripts/fake-github.cjs (commit 3301357). Changed: it serves any number
// of devices directories in one repository, so two apps sharing a repository can be tested (SPEC.md §9
// item 7). `files` is still the map for the directory named in the constructor.

export const TOKEN = "github_pat_" + "a".repeat(30);
export const REPO = "me/sync-data";

const isDevicesDir = (path) => path === "devices" || path.endsWith("/devices");

export class FakeGitHub {
  constructor({ repo = REPO, isPrivate = true, push = true, project = "test-app" } = {}) {
    Object.assign(this, { repo, isPrivate, push, version: 0, shas: 0 });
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
    this.calls.push({ method, path, etag: headers["If-None-Match"], raw: /raw/.test(headers.Accept) });
    if (headers.Authorization !== `Bearer ${this.token}`) return this.json(401, {});
    if (this.rateLimited) return this.json(403, {}, { "X-RateLimit-Remaining": "0" });
    if (path === `/repos/${this.repo}`) return this.json(200, { private: this.isPrivate, permissions: { push: this.push } });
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
      const list = [...files].map(([name, file]) => ({ name, type: "file", sha: file.sha, size: file.bytes.length }));
      return this.json(200, list, { ETag: etag });
    }
    const at = rest.lastIndexOf("/");
    const dir = rest.slice(0, at);
    const name = rest.slice(at + 1);
    if (!isDevicesDir(dir)) return this.json(404, {});
    const live = this.folder(dir);
    const file = (method === "GET" ? dirs.get(dir) : live)?.get(name);
    if (method === "GET") return file ? new Response(file.bytes, { status: 200 }) : this.json(404, { message: "Not Found" });
    if (method === "PUT") {
      const body = JSON.parse(init.body);
      if (file && body.sha !== file.sha) return this.json(409, { message: "sha mismatch" });
      if (!file && body.sha) return this.json(422, { message: "sha not needed" });
      const sha = `sha${++this.shas}`;
      live.set(name, { sha, bytes: Buffer.from(body.content, "base64"), date: this.now().toISOString() });
      this.version++;
      this.commit();
      return this.json(file ? 200 : 201, { content: { sha } });
    }
    if (method === "DELETE") {
      const body = JSON.parse(init.body);
      if (!file) return this.json(404, { message: "Not Found" });
      if (body.sha !== file.sha) return this.json(409, { message: "sha mismatch" });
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
