# Local-first sync through a private GitHub repo: handoff

> **Moved here on 2026-12-12 from Squirrel Tracks** (`docs/local-first-sync-handoff.md`, commit `2649177` plus the
> naming TODO), so the design notes live with the package. They are copied unchanged below this note; "this repo",
> "source paths" and `web-frontend/...` still mean Squirrel Tracks, the first implementation. Where they disagree
> with [`SPEC.md`](../SPEC.md) about the wire format, `SPEC.md` wins. §17 overrides §15-§16 where they differ.
> Section 11 onward is the part every consumer needs; §1-§10 describe Squirrel Tracks' own code and may be trimmed
> later.

A self-contained briefing for a Claude instance (or a person) who will turn this working design into a
project-independent skill plus prompts. Everything here was built and run in the Squirrel Tracks app
(a vanilla-JS, no-backend time tracker). Source paths are relative to that repo. Nothing here depends on
the conversation that produced it.

Sections 1–10 describe the original implementation. Sections 11–16 describe proposed work, not
features already available. The recovery decisions added on 2026-11-25 are in §16.
**§17 records the review of §15–§16 (2026-11-25) and overrides them where they differ:** phase order,
package name and shape, the own-file policy, and the extra work found. Read it before §15.

## 1. The idea in one paragraph

Every device keeps the **full data locally** in a CRDT (Yjs) persisted in IndexedDB, so the app works
offline with no account and no server of its own. To sync, each device publishes **one encrypted file of its
whole state** to a **private GitHub repository** the user owns, and merges the other devices' files. A  
device only ever writes its own file, so there are no write conflicts; the CRDT merges everything else.
Devices never need to be online together. GitHub only sees ciphertext. An optional second path syncs
devices directly over WebRTC when both are open, but it needs a signaling server, so it is off by default.

## 2. Layers

```
UI (app-specific)                    app-grid.js, index.html
  └─ Store (app-specific model)      store.js           Yjs doc, flat maps, merge rules, import/export
       ├─ IndexedDB persistence      y-indexeddb        automatic, the source of truth on a device
       ├─ GitHub sync   (generic)    github-sync.js     encrypted per-device files via the REST contents API
       └─ Live pairing  (generic)    sync.js            y-webrtc + link/QR pairing, currently switched off
Tools (generic)                      scripts/devices.cjs (cleanup CLI), scripts/fake-github.cjs (test double),
                                     scripts/check-signaling.sh
Build                                npm run vendor: esbuild bundles yjs + y-indexeddb + y-webrtc + qrcode
                                     into web-frontend/vendor/yjs.js (committed; no CDN, works offline)
```

The app has **no build step** apart from that one generated, committed bundle. Scripts are classic
`<script>` tags sharing globals; a single `<script type="module">` imports the bundle, opens the store,
starts the sync objects and dispatches an `app-store-ready` event that the UI waits for.

## 3. Data model rules (the CRDT lessons)

These are the rules that made merging correct. They are the most reusable part of the idea.

- **Never nest shared types.** If two devices each create the same nested `Y.Map` while apart, Yjs keeps
  one and silently drops the other's contents. Use **flat `Y.Map`s keyed by composite strings**
  (`date|taskId|slot`, `date|field`). A test creates the same new day on two devices and asserts both keep
  their data.
- **Values must be primitives.** Task records are stored as JSON text. (Plain objects built in another JS
  realm are also rejected by Yjs with "Unexpected content type", which surfaced in the vm-based tests.)
- **Deletes are tombstones**, not removals: deleting a task writes `tombstones[id]=true`; readers filter.
  Clearing a bubble deletes its key (per-key LWW/removal).
- **Identity by UUID, uniqueness by rule.** Two devices can create the same name while apart; after a
  merge a deterministic `dedupeTasks` keeps the lowest id, moves the others' data onto it and tombstones
  the rest. Every device picks the same survivor, so they converge. Run it on load and after remote updates
  (origin-filtered so it does not loop).
- **Origins matter.** Local edits use origin `"local"`, merges from GitHub use `"github"`, imports
  `"import"`, dedupe `"dedupe"`. "Remote change" notifications fire for anything but local/dedupe. GitHub
  pulls must not mark the doc dirty or they would be pushed straight back.
- Imports (backup file, legacy localStorage, legacy cloud export) **merge**; nothing overwrites.

## 4. The GitHub sync protocol (`web-frontend/js/github-sync.js`)

**Repo layout.** `devices/<deviceId>.bin`, one file per browser/device. `deviceId` is 16 hex chars (8
random bytes), generated once and stored under its own storage key so it **survives disconnects**
(otherwise a re-join leaves an orphaned file behind; this really happened).

**File format.** `[1 byte version=1][12-byte random IV][AES-GCM ciphertext]` of
`Y.encodeStateAsUpdate(doc)` (the device's full state). Key: PBKDF2-SHA-256, 200 000 iterations, constant
app-specific salt string, of the shared **secret**. The secret is 16 random bytes, base64url (22 chars),
created on the first device.

**Secrets and links.** Settings per device (localStorage): `repo`, `secret`, `token`, `deviceId`.
The sync **link** is `<app url>#github=<owner/name>&secret=<secret>`. It carries repo and key and
**never the token**; the URL fragment is not sent to servers. A device that opens a link has repo+key but
no token, so it asks for one. The token is a **fine-grained personal access token** limited to the one
repository with _Contents: Read and write_, entered per device and kept only in that browser.

**API calls** (all from the browser; `api.github.com` sends `Access-Control-Allow-Origin: *`, allows
`Authorization`, `Content-Type`, `If-None-Match`, `X-GitHub-Api-Version`, methods GET/PUT/DELETE, and
exposes `ETag`; verified with a preflight request):

| Purpose                          | Call                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Verify repo and token on connect | `GET /repos/{repo}` → `private`, `permissions.push`                                                                     |
| List device files                | `GET /repos/{repo}/contents/devices` with `If-None-Match: <etag>` (304 = nothing new, 404 = none yet)                   |
| Download a file                  | `GET .../contents/devices/<id>.bin` with `Accept: application/vnd.github.raw+json`                                      |
| Publish own file                 | `PUT .../contents/devices/<id>.bin` body `{message, content: base64, sha?}`                                             |
| Cleanup tool                     | `DELETE .../contents/devices/<id>.bin` body `{message, sha}`; `GET /repos/{repo}/commits?path=...&per_page=1` for dates |

Headers: `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`,
`X-GitHub-Api-Version: 2022-11-28`; use `cache: "no-store"` so manual ETags behave.

**Pull.** List with the stored ETag. For each file whose `sha` differs from the last one merged:
download, decrypt, `Y.applyUpdate(doc, state, "github")`, remember the sha. A file that fails to decrypt
is skipped and reported (wrong key or tampering); it never reaches the doc. If **our own file** is missing
we are dirty (publish everything we have); if our own file is undecryptable (written earlier under another
key) we are also dirty and overwrite it.

**Push.** Encode the full state, encrypt, `PUT` with the last known sha of our own file. On 409/422 (our
idea of the file's version is stale, e.g. another tab of the same device wrote it) pull, then retry once.
`dirty` is cleared only if no local change arrived while the request was in flight (a change counter).

**Schedule.** Push 10 s after the last local change (debounced); poll every 60 s while the page is
visible; also on `visibilitychange`→visible and on `online`. Failures leave the doc dirty and recover on
their own. Idle polls are a single conditional request (a 304 is cheap).

**Connect rules** (each added after a real failure):

1. `connect()` verifies the repo/token first and requires `permissions.push !== false`; it returns
   `{private}` so the UI can warn about a public repo.
2. A device **with no key for that repo** is **refused** if the repo already holds device files: it would
   invent a different key and neither side could read the other. It must join through the sync link.
3. **One key per repository.** The secret is reused only when reconnecting to the _same_ repo; a different
   repo gets a new secret, so environments never share a key.
4. Status values: `off`, `needs-token`, `syncing`, `ok`, `offline`, `error`; undecryptable files produce an
   error that names the files and says what to do.

## 5. Live pairing (`web-frontend/js/sync.js`), optional, switched off

`PeerSync` wraps y-webrtc's `WebrtcProvider`. Pairing = random room (16 bytes hex) + secret (16 bytes
base64url) in a link `#pair=<room>.<secret>[&signaling=<urls>]` (QR via `qrcode-generator`); the secret is
the provider's `password` (encrypts signaling and data). Verified working between two browser profiles
with a local signaling server. It is **disabled** (`LIVE_PAIRING_ENABLED = false` in `index.html`)
because it needs a signaling server and the free public ones are gone: the old default
(`wss://y-webrtc-eu.fly.dev`) stopped answering and was checked from two networks. Hosting options
researched in Nov 2026 (recheck, terms change often): Cloudflare Workers + Durable Objects (free plan,
SQLite-backed; would need a small Worker speaking the y-webrtc signaling protocol), Render free web
service (spins down after 15 min idle; works, slow first connect), Oracle Always Free (reduced in 2026),
Fly.io (no free tier for new accounts). Note an https page cannot open plain `ws://` except to
`localhost`, so other devices need `wss://`.

## 6. Security model (honest version)

- **Protected:** confidentiality of contents (AES-GCM, key never in the repo or in transit to GitHub);
  integrity of what is decrypted (GCM tag; a tampered file is rejected). The token is sent to GitHub for
  authentication, but is not included in pairing links or sync files.
- **Visible to anyone who can read the repo:** file names, sizes, commit times (activity pattern).
- **Not protected:** GitHub tokens cannot be limited to a folder or a branch, so anything that can write
  the repo can **delete or overwrite** any file (availability, and rollback to an older state). The
  ciphertext is not bound to its file name (no AAD), so swapping files between devices is not detected;
  an old state merges harmlessly but is a rollback vector. Anyone with the link _and_ repo read access can
  decrypt. Lost link + lost devices = unrecoverable data.
- **Not independently reviewed.** The design, code and tests were all produced in one working session.
  Treat a security review as outstanding work (§11).

## 7. Decision log

| Decision                                         | Why                                                                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local-first, no app backend                      | The user wanted no vendor dependency and no always-on server.                                                                                      |
| Yjs CRDT over a hand-rolled merge                | Proven convergence; edits from offline devices never conflict.                                                                                     |
| Flat maps with composite keys                    | Nested maps lose data on concurrent creation (§3).                                                                                                 |
| One file per device, own file only               | No write races between devices; each merges the rest.                                                                                              |
| GitHub repo as the channel                       | Free, familiar, asynchronous (devices need not be online together), no server.                                                                     |
| Per-device token, secret in the link             | Link can be shared between your own devices without leaking write access.                                                                          |
| Repo per environment, not folder per environment | A token covers a whole repo, so dev code would hold prod's write access. Apps may share a repo per environment (folders); environments should not. |
| Dev badge keyed on the deploy stamp              | Only the deploy workflow writes a real `APP_VERSION.commit`; no domain hardcoding.                                                                 |
| Vendor the Yjs bundle                            | No CDN dependency; works offline; one reviewed artifact.                                                                                           |
| No default signaling server                      | Public ones disappear; a dead default produced silent failures.                                                                                    |
| Live pairing off, not deleted                    | Reversible with one constant; avoids connection errors.                                                                                            |

## 8. Gotchas found the hard way

- **Dual-package hazard:** CommonJS `require("yjs")` and the ESM copy that y-webrtc loads are different
  modules ("Yjs was already imported"). In tests that use y-webrtc, import Yjs as ESM everywhere.
- **y-webrtc keeps one room table per JS realm**, so two devices cannot share a room in one process.
  Tests run each device in a **worker thread** (own registry); they find each other over
  `BroadcastChannel`, which exercises the real encryption/protocol. WebRTC itself needs a browser.
- **`provider.destroy()` leaves y-webrtc's awareness timer running**; also call `awareness.destroy()`
  (done in `PeerSync.stop`) or timers leak on every reconnect. In Node it also keeps the process alive.
- **vm-based tests:** arrays/objects built inside a `vm` context have another realm's prototypes, so strict
  `deepEqual` fails; compare JSON forms.
- **Unref/clear test timers** (a pending `setTimeout` kept `node --test` alive for 8 s).
- **Prettier reformats Markdown tables**, which silently broke later text-anchored scripted edits twice.
  Re-read the file before anchoring on table rows, and make scripted edits fail loudly _before_ committing
  (`set -e`, assert on every replace).
- **Browser console noise:** failed WebSocket connections are always logged by the browser and cannot be
  silenced; stop the cause (unpair/disable) instead.
- **First load needs the network** (no service worker yet); data persistence asks the browser for
  `navigator.storage.persist()`.
- **A device that connects by hand to a populated repo** invents its own key (fixed by the refusal rule);
  the symptom is "data from another device could not be decrypted".

## 9. Verification status

**Automated** (`npm test`, 132 tests at time of writing, Node 20): store merge semantics (concurrent
edits, same-day creation, dedupe, legacy import), GitHub sync against an in-memory GitHub
(`scripts/fake-github.cjs`: convergence between devices never open together, concurrent edits, idle polls
download/write nothing, no push loops, stale-sha recovery for two tabs, wrong key, tampering, offline
recovery, token/rate-limit/offline messages, link round trip, repo-move key rules, device-id migration),
PeerSync with a fake provider plus a two-worker real-provider convergence test, the cleanup CLI.

**Confirmed by hand by the user:** GitHub sync between two browsers against real GitHub (after fixing the
mismatched-key incident); live pairing between two profiles via a local signaling server; Pages deploy of
the new version. **Not verified:** behaviour on a completely empty repo (setup says "add a README" to
avoid it), states above ~1 MB, sustained rate-limit behaviour, token expiry flow, mobile browsers
(especially iOS storage eviction), the CLI against real GitHub, anything on a custom WebRTC network.

## 10. Extraction map for the shared project

| File                                                  | Generic?                 | Needed changes                                                                                                                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web-frontend/js/github-sync.js`                      | **Core, mostly generic** | Hard-coded: storage keys `ettGithubSync`/`ettGithubDeviceId`, folder `devices`, KDF salt `squirrel-tracks-github-sync-v1`, UI wording ("Advanced → Sync with GitHub"). Assumes Yjs (`encodeStateAsUpdate`/`applyUpdate`/`doc.on("update")`) and browser globals. |
| `web-frontend/js/sync.js`                             | Generic                  | Storage key `ettSyncPairing`; only if live pairing is kept.                                                                                                                                                                                                      |
| `scripts/devices.cjs`                                 | Generic                  | Reuses `GitHubSync`; follows its folder/key renames.                                                                                                                                                                                                             |
| `scripts/fake-github.cjs`                             | Generic                  | Add whatever endpoints new features use. Keep it the single GitHub double.                                                                                                                                                                                       |
| `scripts/check-signaling.sh`                          | Generic                  | Only relevant with live pairing.                                                                                                                                                                                                                                 |
| `web-frontend/vendor-src/entry.js` + `npm run vendor` | Generic recipe           | Pin versions; commit the output.                                                                                                                                                                                                                                 |
| `web-frontend/js/store.js`                            | **App-specific**         | Reuse the _patterns_ (flat maps, tombstones, dedupe, origins, legacy import), not the model.                                                                                                                                                                     |
| `web-frontend/js/app-grid.js`, `index.html`           | App-specific UI          | Reusable pieces: boot/module-loader pattern, sync dialog logic, footer status precedence, startup error banner (window error/unhandledrejection filtered to own origin + 5 s watchdog), DEV badge, token/secret handling.                                        |
| `web-frontend/js/*.test.cjs`, `scripts/*.test.cjs`    | Reusable as templates    | The test list in §9 is effectively the acceptance suite for any implementation.                                                                                                                                                                                  |

## 11. Suggested project-independent shape

Rename everything that says `ett`/`squirrel-tracks` to an **`appId`** option that namespaces: storage keys
(`<appId>:github`, `<appId>:device`), the KDF salt (`<appId>-sync-v1`), the IndexedDB name, and the repo
folder (`<appId>/devices/` for shared repos; the current un-namespaced `devices/` stays valid as "empty
folder name" for backward compatibility). Put the link parameters (`github`, `secret`, `folder`) in one
place. Replace the hard-wired Yjs dependency with a small **adapter**:

```js
new GitHubSync({
  appId: "my-app",
  adapter: { encodeState(): Uint8Array, applyState(bytes, origin): void, onLocalChange(cb): void },
  storage, fetch, now, subtle, randomBytes,      // all injectable, as today
});
```

so a non-Yjs app can supply its own mergeable state (the per-device-file, encrypted-blob transport does not
care what is inside, but the app must be able to merge two states without conflicts).

**Skill outline** (`local-first-repo-sync/SKILL.md`): when to use / not use (single user, own devices; not
for multi-user or large data); decision tree (need both devices online at once? → WebRTC path; else GitHub
path); steps: (1) choose the data model and apply the CRDT rules of §3, (2) vendor the bundle, (3) store
layer + tests, (4) add GitHub sync + the in-memory GitHub double, (5) dialog, link and footer status, (6)
dev vs prod, (7) cleanup CLI, (8) checklist of the failure modes in §4 and §8.
**Prompts** worth providing: "add a local-first store to this app", "add GitHub sync", "separate dev and
production data", "review this sync implementation against the invariants", "migrate from a hosted backend
to local-first including a one-off export/import" (the Supabase migration here is a worked example:
export query → JSON → merging import).

## 12. Polish backlog (rough priority)

1. **Folder/namespace support** and the `appId` option (apps share one repo per environment; see §7).
2. **Adapter interface** and packaging as a module without globals (ESM + the current CJS test export).
3. **Remove unreadable files** button in the app (the CLI exists; stray files appear when a browser's
   data is cleared and it returns with a new device id).
4. **Dev safety:** warn when a DEV build connects to a repo that is not the dev one (naming convention or
   an explicit "environment" setting stored with the pairing).
5. **Token expiry:** check whether GitHub returns the fine-grained token's expiry on API responses and warn
   before it lapses; today the footer only reports a rejected token after the fact.
6. **Revocation/rotation:** removing a device means deleting its token, but the key stays valid; add "new
   key" (re-encrypt and republish everywhere) for a lost link.
7. **Integrity hardening:** bind ciphertext to file name/version with AES-GCM additional data; consider
   HKDF in place of PBKDF2 (the secret already has 128 bits of entropy, so the slow KDF adds little).
8. **History growth:** every push is a commit of an incompressible blob. Measure, then consider batching or
   a documented squash procedure.
9. **Opt-in integration test** against a real throwaway repo (env-gated), to close the §9 gaps (empty repo,
   large states, rate limits).
10. **Offline first load** (service worker) and iOS storage-eviction behaviour.
11. **Live updates between tabs of one browser** without WebRTC (y-indexeddb does not sync tabs live).
12. **Independent security review** of §4 and §6.

## 13. Questions the owner still has to answer

**Answered 2026-11-24; the resulting plan is §15.**

- Which other apps will use this, and is their state a Yjs document or something else (decides how much of
  the adapter work is needed)? — _Not decided yet, so the adapter interface ships in the package with the
  Yjs adapter as the default; non-Yjs apps slot in later without an API change._
- Is a shared repo per environment wanted (folders per app), and what is the naming convention? — _Support
  both layouts: a repo per app per environment, and a shared repo per environment with a folder per app.
  Naming convention still open._
- **TODO (owner, 2026-11-26): naming conventions as a global rule or skill.** Candidate for a shared
  `naming_conventions` skill or global rule. Steps: read
  [Call Things What They Are](https://www.saturnci.com/call-things-what-they-are.html), discuss it, draw
  conclusions, then update the naming-convention suggestions here (repo and folder names, and names in the
  package such as `RepoSync`, `own-file-unreadable`, "recovery record") and decide whether a skill is
  warranted. — _Answered 2026-12-15. The article's rule, "call things what they are", sharpened by debating
  `seen-counters` against `highest-counters` into four tests: name what a thing holds or guarantees, not how it was
  obtained; rule out the plausible misreading; be true in every case; keep the spec's wording in comments when it
  pulls another way. The rule is in this repository's AGENTS.md; no skill is needed. The package's public names
  were reviewed against it and renamed before the first publish (see the commit "Rename the public names")._
- Should the skill keep live pairing, or document it as an appendix only? — _Appendix doc only._
- How is the shared code distributed: copied by the skill into each project, or an installable package? —
  _A public npm package, so Dependabot keeps every consumer current and security fixes ship once._

## 14. Reproduce and explore

```bash
npm install
npm test                       # 132 tests, in-memory GitHub, no network
npm start                      # serves web-frontend on :5000 (the page shows a DEV badge locally)
npm run vendor                 # rebuild web-frontend/vendor/yjs.js after changing dependency versions
npm run devices -- list owner/name     # needs GITHUB_TOKEN (and optionally ETT_SYNC_LINK)
```

Start reading at `ARCHITECTURE.md` (system overview), then `web-frontend/js/github-sync.js` and its test
`web-frontend/js/github-sync.test.cjs`. `CLAUDE.md` holds the working conventions for this repo.

## 15. Decisions and extraction plan (2026-11-24)

The owner answered §13 and chose a plan balancing initial effort, security, per-project effort, and
maintenance. Two principles drove it: **format changes get N× more expensive once a second project
adopts the sync** (so wire-format hardening happens first, centrally), and **distribution dominates
maintenance** (a public npm package lets Dependabot keep every consumer current, matching the owner's
existing no-AI-on-a-schedule convention; vendored copies would drift and need hand-patching).

The work happens in the Squirrel Tracks repo and the shared package repository
[mattscilipoti/local-first-repo-sync](https://github.com/mattscilipoti/local-first-repo-sync),
not in devcontainer-kit. Use `git@github.com:mattscilipoti/local-first-repo-sync.git` to clone the
package repository. This is the shared code repository, not a private repository holding sync data;
each consuming app chooses its own private data repository or folder.

### Phase 1 — Harden the format once, in Squirrel Tracks

Everything that touches the wire format or key semantics, while there is exactly one consumer:

- The `appId` option of §11: namespace storage keys, the IndexedDB name, the KDF salt, and the repo
  folder (`<appId>/devices/`; an empty appId keeps the legacy `devices/`).
- Key semantics become **one key per (repo, folder)** — required because both repo layouts are
  supported. In a shared repo per environment, each app folder has its own secret, so one app's link
  never decrypts another app's data. The no-key refusal rule applies per folder; the sync link gains a
  `folder` parameter.
- **Format v2**: AES-GCM additional data binds ciphertext to an unambiguously encoded
  `(appId, folder, deviceId, version)` context to detect file/context substitution. It does **not**
  detect replay of an older valid snapshot in the same context. HKDF replaces PBKDF2 (the secret
  already has 128 bits of entropy). Preserve legacy secrets, salts, storage keys, and paths through an
  explicit migration: export first, read/decrypt/merge v1, then publish v2. Coordinate old and new
  clients before changing writer formats; a new reader supporting v1 does not make old readers
  understand v2. Undecryptable files must be reported and preserved for recovery, not automatically
  overwritten as a migration strategy.
- New fake-github tests: cross-folder isolation, swapped-file rejection, v1→v2 migration, two apps
  sharing one repo.
- Exit criteria: full suite green, plus a real two-browser sync re-verified by the owner.

### Phase 2 — Extract into the shared package repo and publish an npm package

- Package repo: `git@github.com:mattscilipoti/local-first-repo-sync.git`. Planned MIT-licensed contents:
  `GitHubSync` with injected dependencies, the adapter interface with the Yjs adapter as the shipped
  default, `fake-github`, the
  devices CLI, and the tests. ESM with the current CJS test compatibility; no browser globals.
- CI: `node --test` on push, publish on tag, Dependabot on the package repo itself.
- Squirrel Tracks becomes consumer #1: swap to the package, delete the local copies, re-vendor. This
  proves the public API and the migration path before any second project exists.

### Phase 3 — Skill and prompts (minimizes per-project effort)

- `SKILL.md` per §11; live pairing is an appendix document only.
- Ship the acceptance-test templates (the §9 list) with the package so each project copies and adapts
  them.
- The prompts listed in §11.
- Devcontainer-kit tie-in: the skill can live in `~/.claude-devcontainers/shared/` so every generated
  devcontainer already sees it.

### Phase 4 — Steady-state per-project cost (the quantity being optimized)

A new project: `npm install` (with Dependabot) → design its flat-map store per §3 → wire the adapter →
copy the acceptance tests and make them green → create its private sync repo or folder, with a
fine-grained token per device → paste the sync-dialog snippet. No crypto or protocol work per project.

### Phase 5 — One independent security review

Of the hardened package (§12 item 12), including migration, recovery, and rotation, after pilot
validation but before broad multi-project rollout. Shared findings and fixes benefit every consumer;
apps still need their own integration checks.

### Maintenance model

Fixes ship as package versions; Dependabot bumps each consumer; each consumer's copied acceptance suite
catches regressions. Format policy, documented in the package: never break older-version readers within
a major version. Remaining backlog items (token-expiry warning, remove-unreadable-files button,
history-growth measurement) land as minor versions for all consumers at once.

The riskiest phase is 1 (a crypto-adjacent format change), but it is also the best protected: the
existing test suite and the fake-github double. Explicit migration and recovery tests must supplement
them; dirty/republish rules alone do not prove a safe key or format transition.

## 16. Data recovery and credential management plan (2026-11-25)

**Status: agreed direction, implementation still required.** Build this in stages alongside §15.
The user wants evidence that recovery information was saved during auth setup, periodic checks while
access still exists (including token renewal), explicit recovery requirements, and a small management
TUI that automates supported operations and gives clear instructions for the rest.

### What the user manages

Keep these three independent:

- **Recovery record:** save in a password manager or another secure, user-controlled location outside
  browser storage and the sync repo. Generate it in the app: app identifier and URL, environment,
  owner/repo, folder, decryption secret, format/KDF version and required derivation metadata. Record the
  key generation when rotation is supported; retain old records for backups encrypted under old keys.
  A pairing link may omit required future metadata, so it is not the entire recovery record.
- **GitHub account access:** maintain account recovery methods and recovery codes. Tokens are
  replaceable and need not be backed up as part of the recovery record. Prefer a separate, clearly
  named token per app/device to make replacement and revocation understandable.
- **Independent data backups:** keep app-readable exports outside both GitHub and browser storage.
  To survive loss of the sync secret, use either a plaintext export stored securely or an encrypted
  export with independently retained backup credentials. Ciphertext using only the sync secret does
  not cover loss of that secret. Record the backup date and schema version.

Device IDs, SHAs, and file layout should be managed by the software, not memorized by the user.
Data never uploaded or independently backed up cannot be recreated after its only device is lost.
Show the last successful push and pull separately from the last local change.

### Setup and periodic recovery checks

1. During first auth/sync setup, generate and display the recovery record **locally**. Explain where
   to save it; never send secrets to an AI assistant, logs, telemetry, or the code/data repository.
2. Ask the user to save it, hide the original display, then retrieve the saved record and enter a
   randomly selected portion of the secret in a masked field. Compare locally and discard the input.
   Provide an accessible paste/import option for checking the full record. This is evidence of
   retrieval, not proof of durable storage; a checkbox alone is not verification.
3. Mark setup recovery-verified only after a successful check. Permit deferral with a visible warning;
   never block local/offline editing or discard data because confirmation failed.
4. Repeat retrieval checks on token replacement/renewal, secret rotation, and repo/folder migration.
   Also support an elapsed-time reminder while the app is unlocked, since tokens may not expire.
   The reminder interval and snooze policy remain to be chosen; do not require a check on every poll.
5. If the record is unavailable but this browser still holds the secret, re-create the record locally,
   save it, and repeat verification. Export current local data too. Do not invent a new secret merely
   because a token expired or the saved record was lost.
6. Track last successful recovery-record verification and backup restore test separately. Neither a
   valid token nor a successful sync proves that a backup can be restored.

### If something is lost: information required from the user

| Lost piece                                          | User must supply or still have                                                                                                                | Recovery and limits                                                                                                                                                                                   |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token expired, revoked, or lost                     | GitHub account access, repo/folder identity, and a surviving configured browser or saved recovery record                                      | Create a replacement token for the same repo. Retain the existing secret; verify the saved record during renewal.                                                                                     |
| One device lost or browser storage cleared          | Saved recovery record (or one recovered from another trusted browser), GitHub access/new token, and surviving repo snapshots                  | Enroll a fresh browser and merge the available snapshots. Unsynced edits unique to the lost device are gone.                                                                                          |
| Recovery record/link lost, trusted browser survives | Access to that browser with its stored secret                                                                                                 | Re-export the record and local data through trusted local UI, save them, and verify retrieval. GitHub access is needed only if also restoring sync.                                                   |
| All browsers lost, repo survives                    | Saved recovery record including secret/derivation metadata, plus GitHub access/new token                                                      | Download, decrypt, and merge snapshots in a fresh browser. Restore only data that reached the repo.                                                                                                   |
| Secret and all configured browsers lost             | Independently readable data backup, plus its separate password/key if encrypted                                                               | Import into a fresh local store; generate and save a new sync secret. Without such a backup, repo ciphertext cannot recover the data.                                                                 |
| Repo deleted or inaccessible, browser survives      | Access to surviving browser data; GitHub access to create/use a replacement repo                                                              | Export first, merge other available trusted sources, then set up replacement sync and save an updated record. The browser may never have pulled some edits.                                           |
| Repo and all browsers lost                          | Independent data backup and any backup decryption credentials                                                                                 | Restore locally, then configure a replacement repo when GitHub access is available. A recovery record without any data source is insufficient.                                                        |
| GitHub account access lost, repo inaccessible       | A surviving browser or independent backup; account recovery methods to attempt GitHub recovery                                                | Preserve local data without waiting for account recovery. A new account/repo can restore sync, but cannot retrieve missing data from the old private repo.                                            |
| Snapshot corrupt or undecryptable                   | Correct recovery record and another valid snapshot, surviving browser, or independent backup                                                  | Preserve the failed file; try verified sources without destructive overwrite. Report missing data explicitly; do not present partial recovery as complete.                                            |
| Unwanted changes synced to all devices              | An independent pre-change backup or suitable historical snapshot, and credentials to read it                                                  | Restore into an isolated fresh store and inspect/export desired data. Merging an old CRDT snapshot into the damaged live doc does not necessarily undo edits or tombstones.                           |
| Device/token compromised                            | GitHub account access, identification of affected tokens/apps/devices, and trusted data source; recovery record for any needed old ciphertext | Revoke affected access, preserve trusted data, then rotate exposed secrets and re-enroll trusted devices. Replace the saved record and verify it. Already disclosed data cannot be made secret again. |
| Secret/link exposed but tokens remain safe          | Trusted browser/data or backup, current recovery record as needed, and GitHub access                                                          | Rotate the exposed app's secret and migrate trusted devices. Old ciphertext remains readable with the old secret; token revocation alone cannot fix this.                                             |

Deleting a device file or forgetting a token locally **does not revoke GitHub access**. Revocation
requires invalidating the credential at GitHub. Rotation cannot prevent decryption of old ciphertext
an attacker already copied or can still read from repository history.

### Small app/token management TUI

Start as a thin interface over shared recovery/management commands, not a second sync implementation.
Use a local non-secret inventory of apps, environments, repos/folders, device labels, token labels and
known scopes/expiry, plus recovery-check/backup timestamps. Do not put token or secret values in this
inventory; if persistence is needed, use an explicitly configured OS credential store. Mask inputs
and keep secrets out of command-line arguments and logs. The TUI cannot inspect another browser's
localStorage; credential handoff must be explicit and local.

First operations:

- List apps/devices and explain which repo and credentials each uses. Show unknown expiry/status as
  unknown; do not assume GitHub exposes a complete token inventory or expiry information.
- Guide setup/renewal, recovery-record retrieval checks, backup export/inspection, and restore into
  an isolated destination. Browser-owned data still requires the app's export flow.
- Offer "revoke compromised token/device" and "revoke app access". Show affected apps and repos before
  action. Automate only through a verified supported GitHub mechanism and appropriately authorized
  credential; otherwise open the relevant GitHub settings and provide exact steps. Report remote
  revocation as unverified until checked, not as successful because a local entry was deleted.
- Keep credential revocation, deleting device snapshots, and rotating decryption secrets as separate
  actions with separate consequences. Confirm before remote changes or deletion.

**Isolation limit:** GitHub Contents tokens cover a repository, not an app folder. Separate app keys
isolate decryption, not deletion/overwrite permissions. A reused token also makes revocation affect
multiple apps. For true per-app GitHub permission boundaries, use a repo per app/environment and
separate credentials; a TUI cannot make shared-folder tokens folder-scoped.

### Delivery stages and acceptance gates

1. **Recovery essentials, before a second consumer:** define the versioned recovery record; add setup
   retrieval verification, renewal-triggered checks, local-data export and a restore flow. Tests must
   cover missing/wrong records, lost token with intact secret, cleared browser storage, and legacy
   migration without overwriting unreadable files. Exit: restore real saved data into a fresh browser
   using only the saved record and replacement token; also restore an independent export without the
   sync secret.
2. **Routine checks and backup workflow:** elapsed-time reminders with explicit snooze policy,
   last-push/pull/local-change indicators, backup reminders, and isolated restore drills. Verify that
   local-only edits and stale backups are clearly reported and reminders never interrupt offline use.
3. **Management CLI/TUI:** app/device/credential inventory, guided token renewal/revocation, and backup
   inspection/restore commands. Validate operations in a throwaway repo, including manual revocation
   instructions, shared-token blast radius, and no plaintext credential leakage.
4. **Compromise response and rotation:** explicit key generations, old-key backup handling, trusted-data
   selection, staged re-enrollment, and repo-loss migration. Test offline returning devices, partial
   rotation failures, and restart/resume; do not allow stale clients to silently undo rotation. Provide
   a lost-device drill and make old-history confidentiality limits explicit.
5. **Independent review and rollout:** review crypto, migration, recovery, credential storage, and
   revocation paths before broad rollout. Repeat restore drills after relevant format/schema changes.

Implement the essentials first; do not wait for a TUI to make recovery possible. Detailed token
management APIs, reminder cadence, backup storage/retention, and rotation protocol remain design
decisions to verify before implementation.

## 17. Review outcome and revised plan (2026-11-25)

A review of §15–§16 against the code and the outside world. Where this section differs from §15–§16, this
section wins. The working plan lives with the repo owner; this is the part another instance needs.

### Decisions

1. **Order: recovery first, then extract, then harden.** (§15 put hardening first.) The v2 migration needs an
   export and restore path as its safety net, and extraction is mostly mechanical.
2. **A device never silently overwrites its own unreadable file.** It reports it and offers an explicit
   "Replace" that names what is lost. Today's code does overwrite (`pull()` marks the device dirty when its
   own file cannot be decrypted); that repaired a real mismatched-key incident but would let an old client
   destroy a v2 file, and it contradicts §15's "preserve for recovery". This change must reach **every device
   before any v2 writer exists**.
3. **Package: generic core plus a GitHub transport, named `local-first-repo-sync`.** The repository is
   `github.com/mattscilipoti/local-first-repo-sync` (renamed from the earlier name, now public, still empty).
   The name stays accurate for the default
   transport and **peer-to-peer is the headline in the positioning, not the name** (see "Positioning" below).
   Peer-to-peer here means the replication sense: every device is an equal replica and any device can merge
   any other's state, with no authoritative server or app-owned account. Devices do **not** connect to each
   other directly on the default path; only the optional WebRTC appendix does.
4. **Publish early as `0.x`, clearly experimental**, from the package repo's CI. npm provenance requires a
   public source repo (done); trusted publishing needs npm >= 11.5.1 and Node >= 22.14 in the publish job
   only. 1.0 waits for the independent security review (§15 phase 5).

### Positioning (decided 2026-11-25)

Keep the name `local-first-repo-sync` and lead with peer-to-peer in every description, so people looking for
that property find it without the name over-promising.

- **Tagline / README first line / npm `description`:** "Serverless, peer-to-peer-style sync for local-first
  apps: every device is an equal replica, merged through a git repository you own, end-to-end encrypted."
- **npm `keywords` and GitHub topics:** `p2p`, `peer-to-peer`, `local-first`, `crdt`, `yjs`, `serverless`,
  `end-to-end-encryption`, `offline-first`, `sync`.
- **Claims that are true:** no server or account owned by the app's author; devices are equals; contents are
  end-to-end encrypted with a key the host never sees; works offline; the user owns the storage.
- **Claims to avoid:** "direct device-to-device connections" (only the WebRTC appendix), "no third party sees
  anything" (the host sees file names, sizes and commit times), and "decentralized storage".
- The skill (`SKILL.md`) description and prompts use the same phrasing so the term surfaces when it is searched.
- Revisit the name only if WebRTC becomes a first-class shipped transport; then a name that includes p2p would
  be literally true.

### Core and transport

The sync logic mixes protocol with GitHub calls (about a dozen sites in `github-sync.js`: verify, request and
error mapping, list/read/write). Split it:

- **Core (`RepoSync`):** adapter, encryption, pull/push, dirty tracking, scheduling, status, link and recovery
  record.
- **Transport (`GitHubTransport`, the only one shipped at first):**
  `verify() -> {private, canWrite}` (optional hint), `list(dir, {etag}) -> {notModified, etag, files:[{name,
version, size}]}` (a missing directory is empty), `read(dir, name) -> bytes`, `write(dir, name, bytes,
{expectedVersion, message}) -> {version}` (conflict raises a conflict error), `remove(dir, name, {version,
message})`, optional `history`/`readAt` (used by `recover --at`), and normalized errors (`auth`, `forbidden`,
  `notFound`, `conflict`, `rateLimited`, `network`, `server`). Settings record the transport kind; legacy
  settings read as `github`.
- Other source-repository hosts are an **assumption, not a promise**. Gitea/Forgejo have a GitHub-like contents
  API; GitLab's repository files API has a different version and conflict model. Each needs its own check of
  browser CORS, token scoping and conflict semantics before it is supported. Because each device writes only
  its own file, compare-and-swap is needed only for the same-device two-tab race.

### Gaps found (all now part of the plan)

1. **No CI and no Dependabot config existed.** Added in Stage 0 (see below). The committed `vendor/yjs.js` is
   generated, so a dependency bump leaves it stale; CI rebuilds it and fails on any difference.
2. **Own-file overwrite policy** (decision 2).
3. **v2 rollout must be two-phase:** release "reads v1+v2, writes v1" everywhere, then "writes v2". A client
   must never overwrite a file whose version byte is newer than it understands; it reports "update the app".
4. **`appId` must not rename app-owned storage.** §15 lists the IndexedDB name among the namespaced items, but
   persistence belongs to the app (y-indexeddb); renaming `squirrel-tracks` would make existing data look gone.
   Legacy mode keeps `ettGithubSync`, `ettGithubDeviceId`, the salt string and the folder `devices/`.
5. **ESM and CJS.** Node 20 cannot `require()` ESM and the tests are `.cjs`: publish both from one source with
   an `exports` map, with no browser globals (inject the visibility/online hooks and the scheduler).
   **Superseded 2026-12-15 (owner): ESM only.** Node 20 reached end of life on 2026-04-30, and Node 22.12+ can
   `require()` an ESM package, so a CJS build would add a second output to test for no supported Node line. The
   package needs Node >= 22.12; the tests are `.mjs`. The rest of this item stands: one `exports` map, no browser
   globals.
6. **A `recover` command** that downloads all device files, decrypts them with the recovery record, merges
   with Yjs and writes an `.ettbackup`; `--at <sha|date>` reads an older commit. This is the real "all browsers
   lost, repo survives" and "unwanted changes synced" path, and it is testable without a browser. It needs
   per-file history in the fake repository.
7. **Recovery record schema and `joinFromRecord`.** A record is a superset of the sync link; restoring from it
   bypasses the "populated repo" refusal because it carries the key.
8. **Separate last-push, last-pull and last-local-change times** (today there is only `lastSuccess`).
9. **The backup file is plaintext Yjs state with no schema or date.** Add metadata; a passphrase-encrypted
   export is optional, since the plaintext export already restores without the sync secret.
10. **An opt-in integration test against a real throwaway private repo** before any wire-format change; the
    fake cannot show empty-repo, history or rate-limit behaviour.
11. **A golden v1 fixture** (deterministic IV and secret) generated from today's code, so extraction and v2 can
    prove byte-compatibility with files already in a real repository.
12. Still open: reminder interval and snooze defaults, and the repo/folder naming convention.

### Revised stages

- **Stage 0, foundations (done):** `.github/workflows/ci.yml` (tests, lint and format on Node 20 and 22, plus a
  "vendored bundle is up to date" job) and `.github/dependabot.yml` (npm with the Yjs-related packages grouped,
  and github-actions). A Dependabot PR that changes those packages fails CI until `npm run vendor` is committed.
- **Stage 1, recovery essentials in the app:** the own-file policy; the recovery record, retrieval check and
  `joinFromRecord`; push/pull/local-change times; backup metadata; the `recover` command and fake-repo history.
  Exit: restore real data into a fresh browser using only the saved record and a replacement token, and restore a
  plaintext export without the secret. Ship to all devices before any v2 writer.
- **Stage 2, extract with no behaviour change:** the core/transport split, ESM+CJS build, golden v1 fixture,
  CI and a tagged release workflow with provenance, then the app consumes the package. Publish `0.x`.
- **Stage 3, harden to v2 inside the package:** folder namespacing, one key per (repo, folder), HKDF and
  AES-GCM additional data, two-phase rollout, cross-folder and skew tests, and the integration test above.
- **Later:** skill and prompts (live pairing as an appendix), the rest of §16, a second transport only if a real
  need appears, and the independent security review before 1.0.

## 18. What Squirrel Tracks implemented (2026-12-12)

Added after the move here. It records what the first implementation built after §17, so the spec and these notes
match the code. The source is Squirrel Tracks' commits `cde8b44` through `f25a716` (recovery, own-file handling,
`recover`, project folders and the migration into them). Where this section differs from §15-§17 about what exists,
this section is current; where it differs from [`SPEC.md`](../SPEC.md) about the wire format, `SPEC.md` wins.

**Done (§17 Stage 1, in the app):**
- The own-file policy: a device never silently replaces its own unreadable or newer file. It holds, reports
  `own-file-unreadable` or `needs-update`, and replaces only after an explicit choice that names what is lost.
- The recovery record, with a masked retrieval check (4 random positions of the secret), a 90-day reminder and a
  7-day snooze, and `joinFromRecord` to restore from it. Only non-secret status is stored.
- Separate `lastPull`, `lastPush` and `lastLocalChange` times.
- The `.ettbackup` wrapper (magic line, JSON metadata with date and app version, then the Yjs state); bare older
  backups still load, but an older build cannot import the new format.
- `scripts/devices.cjs recover`: reads every file readable with the record, optionally as of a date or commit (the
  contents API `ref`), merges them and writes a backup. It never writes to the repository.
- Unusable files are remembered by `sha` so polls do not refetch them; `recover` warns about newer-version files.

**Project folders (changes §15's "`appId` namespaces the repo folder"):**
- The name in the code is **project**, and it is a prefix: files live in `<project>/devices/<deviceId>.bin`. New
  setups use `squirrel-tracks`; setups from before keep `devices/` at the repository root (project empty).
  `project` travels in the link (`#github=…&secret=…[&project=…]`) and the recovery record. SPEC.md uses the same
  word. The `/1` recovery record's `folder` field holds the whole devices directory, not the project.
- Moving a root setup into the project folder keeps the key, reads the old directory read-only until it is deleted,
  republishes the merged data, and a new device with no key refuses to start when **either** directory already has
  files. Nothing is deleted automatically.

**Still open or not yet built:** the extraction and format v2 (Stages 2 and 3), the `RepoSync`/transport split, the
opt-in integration test against a real repository, the golden v1 fixture for extraction (the v1 vector in this
repository is generated from today's encryption and checked against it), and the Squirrel Tracks working-tree
changes made after `f25a716`, which were not read for this section.


## 19. Telemetry and OpenTelemetry (decided 2026-12-15)

**Decision:** no telemetry in the package for now. Use the simplest thing that meets a real need, and add
OpenTelemetry only when an app has a collector and a question it answers. For "why didn't this device sync?", the
first tool is a local, on-device view built from `status()` and its codes, not a backend: this design has none.

**Rules for any telemetry, whoever adds it** (the package later, or an app today):

- **Never:** the secret, the token, a link, a recovery record, or any plaintext state.
- **Not by default:** repository name, project, device ids, file names and shas. They are the metadata the host
  already sees (SPEC.md §10); a collector should not learn them too.
- **Fine:** outcome and error codes (`conflict`, `rate-limited`, `wrong-key`, `rollback`, ...), counts, durations,
  byte sizes, HTTP status.

**Watch out today:** an app that turns on OpenTelemetry's automatic `fetch` instrumentation will typically record
every GitHub request URL, which contains the repository name, the project and each device's file name. Such an app
should filter or redact those spans.

**What to keep, so adding it later is cheap:** the `transport` factory (a tracing wrapper around a transport sees
every host call without touching the core), `sync()` as one round with a clear start and end (one span per round),
and the stable codes on errors and `status()`. If it is added, depend only on `@opentelemetry/api` as an optional
peer dependency, behind its own export, so apps that do not use it pay nothing.

## 20. GitHub served small snapshots converted to UTF-8 (found 2026-12-15)

**What happened.** The first run of `test/real-github.test.mjs` against a private repository failed all three
tests, although the same code passed against the fake. A second device did not see the first device's data,
reported the first device's file as `newer`, and wrote a file the first device then rejected as `wrong-key`, with
both devices holding the same secret.

**How it was found.** Two scripts, kept in `scripts/` so the check can be repeated (each needs
`REPO_SYNC_TEST_REPO` and `REPO_SYNC_TEST_TOKEN`, prints neither secrets nor the token, and deletes its files):

- `scripts/probe-github-requests.mjs` logs every request. It ruled out the first guess, that listings lag behind
  writes: every write was visible in the next listing and download within about 150 ms. It showed instead that a
  second device's file was 67 bytes where the fake makes 43, so bytes were changing between devices.
- `scripts/probe-github-bytes.mjs` compares what was sent, what GitHub stored and what each download returns. A
  file of all 256 byte values came back exactly. A 43-byte sealed file was stored exactly (`size: 43`) but served
  as 60 bytes by every form of the contents API, raw and JSON alike: `0x96` came back as `e2 80 93`, the UTF-8
  for Windows-1252's en dash.

**The cause.** GitHub's contents API treats a file with no zero byte as text, guesses its encoding, and serves it
converted to UTF-8. The 256-value file has a zero byte, so it was left alone. An encrypted file of a few dozen
bytes has no zero byte most of the time (about 85% at 43 bytes); a large one almost always has one. So small
states, such as a new device's first file, were corrupted in transit and large ones were not. The `newer` report
fits a guess other than Windows-1252 changing the first byte as well; that part is inferred, not observed.

**The fix.** Download from the git blobs API by the `sha` the listing gives (`GET /repos/{repo}/git/blobs/{sha}`,
base64 `content`), and check the bytes against the sha, which is git's hash of them (SHA-1 of `blob <size>\0`
then the bytes). A host that changes bytes then shows as an error, not as a file that looks damaged or written
under another key. SPEC.md §6 now says this; the wire format did not change.

**Guards against a return.** The fake uses real blob ids, serves blobs, and converts contents-API downloads the way
GitHub does, so reading through the contents API again fails 28 ordinary tests. The contract test and the
real-GitHub test use bytes with no zero byte; the real-GitHub test's first payload contained `0x00`, which is
why it could not have caught this on its own.

**Lessons.**

- A fake encodes what we believe about the host. Check that belief against the real host, with data shaped like
  real data, before relying on the fake.
- Test binary round trips with bytes that have no zero byte as well as with all byte values: the two behave
  differently on hosts that sniff for text.
- Where the host names content by hash, check downloads against it. It turns silent corruption into an error.

**Still open.** In the first failed run, a listing straight after a write was empty once. The probe did not
reproduce it and the fixed test passed, so it is not explained. If it recurs, run the requests probe.

**Consumers.** Squirrel Tracks downloads through the contents API with the raw media type and has this bug now;
`docs/extraction-plan.md` describes its fix.
