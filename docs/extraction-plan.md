# Extraction plan (replaces Squirrel Tracks' `stage-2-extraction-plan.md` and its Stage 3)

Written for: whoever (person or AI) builds the package. Source of the code: Squirrel Tracks at commit `3301357`.

## Decision (owner, 2026-12-14)

The package writes **format v2 from its first release**. There is one user, one browser and one phone, so we do not
keep v1 readable and we do not do the two-phase rollout of SPEC §9. Existing data moves by **export, then import**:
export from the current Squirrel Tracks app, publish nothing from v1 code, start a fresh v2 sync, import.

Why this is safe enough: the only data at risk is the owner's own, and a local export (plaintext backup) is taken
and checked before the old sync is switched off. The old v1 files stay in the old repository folder, untouched, as
a fallback until the owner deletes them.

## What this removes from the old plan

- Golden v1 fixture, legacy names as option defaults, `legacyDir` and `pullLegacy()`, the empty-root-folder case.
- SPEC §9, `test-vectors/v1-legacy.json`, `openLegacyV1`/`sealLegacyV1`, the `legacy` read outcome beyond
  "unreadable". (A version byte of 1 is reported as `malformed`-like unknown, never overwritten, per R3.)
- Link and recovery `/1` compatibility (`github=`, `local-first-recovery/1`, `folder`).
- The "no behaviour change" rule. Behaviour changes where SPEC v2 says so.

## What stays

- SPEC v2 and its vectors are the authority. `reference/format.mjs` stays tiny and dependency-free.
- Rules R1-R12 and the §9 acceptance list. Map the extracted tests to §9 and fill any gap (R7, R8 first).
- Key per (repository, project): decided in SPEC §2.
- Core and transport split, injected dependencies, injectable user-facing strings, no browser globals.
- Consumer is Squirrel Tracks; its code is changed from its own repo, not from here.

## Steps

1. **Clean the spec. Done 2026-12-14.** §9 and the v1 vector are gone; the `/1` and `github=` notes are gone. The
   key-check value (§4) and the rollback counter (§5, R11-R12) are in the spec, the reference code, the vectors and
   the Python check. Regenerating the vectors is stable.
2. **Port the code** from `3301357` (`github-sync.js`, `recovery.js`, `devices.cjs`, `fake-github.cjs` and their
   tests), then change it to v2: HKDF key, AAD, `appId` and `project` options, `repo=` link,
   `/2` record. Keep the fake at the `fetch` level. **Done 2026-12-15** (commit `7fd4874`): `src/repo-sync.js`,
   `src/recovery.js`, `src/cli/devices.js`, `src/testing/fake-github.js`, with tests in `test/`, including the §9
   items the old suite lacked (R7, R11-R12, outcomes, two apps in one repo, R10). ESM only, Node >= 22.12: Node 20
   reached end of life on 2026-04-30 and 22.12+ can `require()` ESM, so the CJS build is dropped (owner
   confirmed ESM-only on 2026-12-15). The `port/3301357/` baseline of unchanged originals was removed in the same commit.
   Squirrel Tracks' own `docs/stage-2-extraction-plan.md` (pushed 2026-12-15) is superseded by this file: the owner
   confirmed v2-only on 2026-12-15. Use it only for facts about the code.
3. **Transport split:** `GitHubTransport` with verify, list, read, write, remove, optional history. **Done 2026-12-15:**
   `src/transports/github.js`; RepoSync and the CLI build no URLs. `RepoSync` takes a `transport` factory, and
   `test/transport-contract.test.mjs` is the list a new host's transport must pass.
4. **Acceptance:** the §9 list as tests, run against the fake. Python check still passes. **Done 2026-12-15:** test
   titles name the §9 items and rules they cover, and `test/spec-coverage.test.mjs` fails when an item or rule in
   SPEC.md has no test. Mapping found R2, R6, R1 (across a busy history) and R3 for a damaged or malformed own
   file untested; those tests were added and checked by breaking the code they guard.
5. **CI and release.** CI **done 2026-12-15** (commit `ef2dc01`): `node --test`, the vector regeneration check
   and `python3 test/verify_vectors.py` on Node 22, 24 and 26 (every supported line), and Dependabot. Release
   **not started**: tag publishes to npm with provenance, `0.x`, README says experimental. Needs the owner's
   approval first (outward-facing). Not needed for step 7: Squirrel Tracks can depend on this repository as a git
   or local-folder dependency.
6. **Public names. Done 2026-12-15** (commit `f182402`): reviewed with the owner against the naming rule now in
   AGENTS.md (background in `docs/design-notes.md` §13), including the stored names. Internals became `#private`
   in `2ad035e`, with `hasUnpublishedChanges`, `unusableFiles()` and `isRunning()` as the public views.
7. **Squirrel Tracks swap** (its own session): replace the local copies, then run export, new sync, import.
   What changes for it, beyond the v2 format: `GitHubSync` is `RepoSync` with a required `appId`
   (`squirrel-tracks`); `autoSchedule` is `backgroundSync`; the visibility and online hooks come from
   `browserHooks()`; `joinFromHash` is `joinFromLink` (a whole link or its `#...` part); `link(base)` is
   `syncLink(baseUrl)`; status `off` is `not-set-up` and `needs-update` is `needs-app-update`, and every status and
   error carries a `code` its UI can key off instead of the English text, which it can replace via `messages`;
   merges are tagged with origin `repo-sync` (option `repositoryOrigin`), where Squirrel Tracks used `github`.
   Recovery: the `Recovery` class becomes functions (`buildRecoveryRecord`, `parseRecoveryRecord`,
   `recoveryRecordToText`, `pickChallengePositions`, `checkChallengeAnswer`) and `RecoveryReminder`; old
   `ETTBACKUP1` exports import with `unwrapBackup(bytes, { headers: ["ETTBACKUP1\n", BACKUP_HEADER] })`. Storage
   keys are new (`squirrel-tracks:sync-connection`, `:device-id`, `:highest-counters`, `:recovery-reminder`), which is
   right for a fresh v2 sync: the old `ettGithubSync` settings are left alone. The CLI is `local-first-repo-sync`
   with `--app squirrel-tracks` and `REPO_SYNC_LINK`. Downloads go by blob sha (design notes §20), which fixes
   Squirrel Tracks' download bug as part of the swap. Before switching, the owner runs `npm run test:github` here
   and a real two-device sync of Squirrel Tracks on a throwaway repository: the fake cannot show rate-limit
   behaviour, or how the app itself behaves against GitHub.
8. **Consumers beyond Squirrel Tracks (owner, 2026-12-21).** triplog (the Pixel app first, then its TUI) moves onto
   sync before picr: [`briefs/triplog.md`](briefs/triplog.md). Both triplog apps are Go over one `core` module (the
   phone is Kotlin only for the screen, bound with gomobile), so **no Kotlin implementation of the format is needed**
   and the Go code is the one that matters. The owner chose to **import the Go code as a Go module, not copy it**
   (this changes `briefs/picr-tui.md`, which still says copy; update it when the module exists). The stored record
   is named `shift` in the snapshot, though triplog's code still says `Session` (its glossary: a shift holds
   sessions). Order: the module (below), then triplog's adapter and phone, then the TUI. picr-web and the picr TUI
   follow, with their briefs.
   - **The Go module. Done 2026-12-21** (branch `reposync-go-module`): `reference/go` became `reposync-go/`, module
     `github.com/mattscilipoti/local-first-repo-sync/reposync-go`, package `reposync`. The name follows the Go
     convention for a project's per-language library (`grpc-go`, `protobuf-go`), which tooling reads as the package
     name, so importers need no alias. Tags carry the directory (`reposync-go/v0.x.y`); none made yet (owner's
     approval first). It is now an implementation other programs rely on: AGENTS.md says it must agree with the
     vectors like the JavaScript. The repository is public, so no Go credentials are needed. Its exported names were
     not designed as an API; review them before 1.0 (step 6's naming rule). `briefs/picr-tui.md` carries a note that
     "copy" now means "import" and has not been rewritten.

## Still open

- **Squirrel Tracks has a live download bug; fixed by the swap, not before (owner, 2026-12-15).** Its download
  uses the contents API with the raw media type, which GitHub serves converted to UTF-8 when a file has no zero
  byte (found 2026-12-15 by the real-GitHub test; SPEC.md §6, Download; design notes §20). Small snapshots usually
  have no zero byte, so its devices can report other devices' files as wrong-key, newer or damaged. The owner
  chose to wait for step 7 rather than patch it separately, because the app is rarely used and the swap starts a
  fresh v2 sync anyway. Until then:
  - Nothing is lost: GitHub stores the files correctly, and each device keeps its own data locally. Only
    downloads are garbled, mostly while states are small.
  - Do not act on the app's advice for those reports (deleting another device's file, replacing this device's
    own file). It would discard a good copy because of a download problem.
  - If the swap is delayed for long, the fix is small and can be taken alone: download by sha from
    `GET /repos/{repo}/git/blobs/{sha}`, decode the base64, and check the bytes against the sha.
- Real-repository integration test: **done 2026-12-15.** Its first run found the download bug above; after the
  fix all three tests passed against a private GitHub repository.
  `test/real-github.test.mjs` runs the transport checks, history by date, a two-device sync, a third device under
  another key, and a state above 1 MB against a private repository kept for testing (`npm run test:github`, with
  `REPO_SYNC_TEST_REPO` and `REPO_SYNC_TEST_TOKEN`; skipped in `node --test` and CI). The fake now converts
  contents-API downloads the way GitHub does, so the ordinary tests catch a return to that API. A repository with
  no commits was checked on 2026-12-16 (`REPO_SYNC_TEST_EMPTY_REPO`, commit `2be797c`). Still unverified:
  sustained rate limiting and expiring tokens. The owner also tried a repository with no commits by hand
  (2026-12-19); what that covered was not recorded, so the Go device's first write to such a repository is
  still unverified. `npm run test:github` starts with `scripts/preflight-github.mjs`, which checks the
  repositories, token and Go before any write.
- **Found by the Squirrel Tracks swap (2026-12-16).**
  - Fixed: the CLI's `delete --unreadable` deleted format v1 files as malformed, though they decrypt with the
    old app's key. It now lists them as "format v1" and deletes one only when it is named and `--force` is given.
  - Fixed: rollback counters were kept for one (repository, project) only, so moving to another and back forgot
    the first one's counters and could miss a rollback there. They are now kept for each one; the older
    one-dataset entry is still read.
  - Fixed (owner chose refusing over staging): `joinFromRecord` on a device already set up with a different
    repository, project or key switched to the record's key at once. It now throws `record-replaces-connection`
    unless called with `{ replaceConnection: true }`, which the app passes after asking the user, for a device
    whose key is wrong (status `key-mismatch` or `this-device-key` advises restoring). Squirrel Tracks can drop
    its own guard for this and use the code.
  - Fixed after the hand test of `6d0d4cc`: a device that joined with a mistyped secret published its first file
    at once, under a key no other device has; the file stayed until deleted with the CLI. New rule R13 (SPEC.md §6,
    acceptance item 12): a device that got its secret from a link or record, has no file of its own, has read no
    other device's file and finds a `wrong-key` one does not write, and reports `this-device-key`.
  - Fixed with it: `other-device-key` blamed the other device even when this device could only read its own
    file, which is also what the device with the wrong key sees. That case is now `keys-differ`, with wording that
    names no culprit; `other-device-key` remains for when another device's file also reads. Squirrel Tracks
    handles the new code where it handles `other-device-key`.
  - Not planned (owner, 2026-12-16): a reader for format v1 files. Only the owner has v1 data, and the export
    and the old app version are its route. Revisit only if someone else turns out to have v1 data.
- Nothing in the format is open any more (the counter and key check were added in step 1). Items left in SPEC §11
  (history pruning, rotation, device registry, state size) do not change the file layout.
