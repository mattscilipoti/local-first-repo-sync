# Brief: sync triplog (the phone first, then the TUI) through a GitHub repository, in Go

Written for: the AI session (and the owner) working on `triplog` in the `deliverd` repository. This repository keeps
a copy as the record of what was handed over.

triplog's data lives on each device: the Pixel app and the TUI each have their own SQLite database, with the same
schema, through the shared Go module `triplog/core`. This brief is about syncing them the way the
[picr-web](picr-web.md) and [picr-tui](picr-tui.md) briefs do: each device publishes its whole state, encrypted, as
one file in a private GitHub repository the owner controls, and merges the other devices' files. Devices need not
be online together, and there is no server. The "peer to peer, with no server" plan in `triplog/README.md` and
`tui/HANDOFF.md` is replaced by this one; update those texts.

**The phone needs no Kotlin implementation of the format.** Its logic is Go (`triplog/phone/phone.go`, bound with
gomobile on top of `triplog/core`). So the sync code is written once, in Go, beside the data, and both apps use it.

Read this brief, then `reposync-go/README.md`, then SPEC.md in full (§1 merge, §2 names, §4 key, §5 file and
counter, §6 GitHub, §7 link, §8 recovery record, §9 acceptance list, §12 status codes). SPEC.md and the vectors are
the authority where this brief or the Go code is unclear. Also read `docs/briefs/picr-tui.md`: it says what each
Go file does and what an app must add, and this brief does not repeat it.

## Rules for this session

- **Do not edit this repository's spec, vectors, JavaScript or Go from deliverd.** If something is unclear, wrong or
  missing, stop and describe what is needed; the owner changes it in `local-first-repo-sync`. Never edit a vector.
- Ask before anything outward-facing: pushing, creating repositories, changing GitHub settings.
- Never put a real token, sync secret or recovery record in a file, test, log, commit, command-line argument or the
  conversation. Do not put real trip data in a test either; use made-up records.
- The format is experimental and **not independently security-reviewed**. Say so wherever the apps describe syncing.
  Trip data holds locations and odometer readings, so do not claim it is safe for sensitive data.
- **Never invent a format variation.** If your code and the vectors disagree, your code is wrong.
- Follow deliverd's own rules (`AGENTS.md`): docs are part of the feature, and the glossary's words are the words.
- Before real data, take a copy of each database (`adb exec-out run-as triplog.phone cat files/triplog.db` for the
  phone, as in `phone/README.md`). That is the export for this change.

## Decisions already made (owner)

- **The Go package is imported as a Go module**, not copied (see "The Go module"). Pin it to the tag
  `reposync-go/v0.3.0`, and note the version in `go.mod`'s comment or the README.
- **`appId`: `triplog`.** It is part of the key and cannot change without a migration (SPEC.md §2).
- **The stored record is a shift.** In `core`, `Session` is the record of a shift (GLOSSARY.md: the log starts, and
  later ends). A *session* in the glossary is a business stretch inside a shift, which analysis derives and nothing
  stores. So the snapshot says `shift` from the start, whatever `core` still calls it locally. The local rename
  (`Session` to `Shift`, `session_id` to `shift_id`, the `sessions` table, about 57 files, with a migration) is a
  separate job and **does not block sync**. Say in a comment, once, at the mapping, why the names differ.
- **The shift's tax facts move up into the shift record.** `SessionTax` (left home, home again, categories,
  verified at) belongs to the shift per the glossary and sits on the first session today. In the snapshot it is
  `shift.tax`. How `core` stores it locally is for the rename job.
- **Merge is per row, last writer by hlc.** Every row has one `hlc`, so two devices editing different fields of one
  entry lose one of the two edits. That is accepted; record it in the README.

## Decisions for the owner before starting

These are stored or permanent, so settle them first.

- **Repository and project.** `project` defaults to the `appId`. Either a private repository for triplog alone, or
  the shared `deliverd-data` with project `triplog` beside `picr` (SPEC.md §2). Each project has its own key either
  way. It must be the same on every triplog device.
- **Whether evidence is written for merged changes.** `core` keeps an append-only, hash-chained `evidence` log of
  changes. A merge changes rows without a person acting. Decide whether to log "merged from sync" as one evidence
  record per round (what changed, counts), or not at all. Do not merge the `evidence` tables themselves.
- **Where the first sync starts.** Both the phone and the TUI hold data. Union by id merges both, so either may
  start; pick the one with more, and join the other from the link. Never create a second secret (R5, R6).
- **Compression.** The snapshot is UTF-8 JSON. The package never looks inside the state, so an app may compress it.
  Measure the real databases first (see "What is not verified"); do not add compression unless they are large, and
  if you do, put it behind the schema identifier so it can be told apart.

## The snapshot schema: `triplog-sync/1`

UTF-8 JSON, the first field is `schema`:

```json
{
  "schema": "triplog-sync/1",
  "shifts":  [ { "id": "...", "startedAt": "...", "endedAt": null, "startOdometer": null, "endOdometer": null,
                 "startFrom": null, "endFrom": null, "carrier": null, "vehicle": null, "payCents": 0,
                 "tax": null, "hlc": "...", "deleted": false } ],
  "entries": [ { "id": "...", "shiftId": "...", "occurredAt": "...", "action": "...", "hlc": "...",
                 "deleted": false, "...": "every other column of the entries table" } ],
  "gigs":    [ { "id": "...", "hlc": "...", "deleted": false, "...": "every column except the session link" } ]
}
```

- **Every row, tombstones included.** Leaving out a deleted row brings it back on the other devices (SPEC.md §1).
- **Stamps and times are copied as stored**: `hlc` strings and the fixed-width times (`2006-01-02T15:04:05.000Z`),
  so they sort as text. The hlc's node part makes a stamp unique to a program; a device never changes another's.
- **Names:** `shiftId` for the entry's link, `shift` for the record, as decided above. Use the glossary's words for
  anything else you add. Names inside the snapshot are stored names: settle them before anything writes them.
- **Not in the snapshot:**
  - `documents` (the scans, and the folder they live in) and `evidence` (a chain per database);
  - `gigs.session_id`, the link between a gig and a shift, which is local to the device (`Store.LinkGig`: it does
    not change the gig's hlc). A merge must **keep the local link** of a gig it already has, and must not create
    one for a new gig;
  - `meta` (`last_hlc` is kept by the clock, see the merge).
- **Unknown fields are ignored on read** and unknown ones in a row are not an error: adding a field a reader
  ignores needs no new schema identifier.
- **A schema it does not know:** `triplog-sync/N` with N above what this build reads returns
  `reposync.ErrStateFromNewerApp`, having written nothing; anything that is not a triplog schema at all is an
  ordinary error. (SPEC.md §5.)

**Changing the schema later: two releases.** The same as picr: first a build that *reads* the new schema and still
*writes* the old one, then, once the devices that matter run it, a build that writes the new one. A phone can be
offline for weeks. `ErrStateFromNewerApp` is the backup for a device that was missed, not a plan.

## The Go module

The Go code is the module `github.com/mattscilipoti/local-first-repo-sync/reposync-go` (package `reposync`), in
the `reposync-go/` directory of this repository, which is public. It was `reference/go` until 2026-12-21. Import it;
do not copy it:

```sh
go get github.com/mattscilipoti/local-first-repo-sync/reposync-go@v0.3.0
```

- **Pin the tag** `reposync-go/v0.3.0` (see [triplog-update-v0.3.0.md](triplog-update-v0.3.0.md): a link no longer
  replaces a connection by itself, and `OpenFileStorage` takes a lock; `Encode` returns an error, and the fake GitHub
  is the package `reposynctest`). Tags are `reposync-go/v0.x.y`. Note the version in the README
  beside the dependency. Its exported names were not designed as an API and may change before 1.0, so
  take updates deliberately and read the changes.
- Go finds it without `GOPRIVATE` or credentials. The build that runs `gomobile bind`
  (`phone/android/build-core.sh`) needs network access to the Go module proxy; check that it has it, and if the
  devcontainer needs a change, say what and stop for the rebuild (deliverd's `AGENTS.md`).
- Do not copy its tests either. The fake GitHub is the package `.../reposync-go/reposynctest` (`reposynctest.New`,
  `Client()`, `Put`, and switches for offline, rate limiting and failing writes; see its `fake_test.go` for two devices
  through it), and the toy app is `reposync.ToySet`. If something you need is not exported, stop and describe it for
  the owner.

## What to build

### 1. The adapter, in `triplog/core`

A new package (for example `triplog/core/reposync` or `triplog/sync`) that connects `core.Store` to the package's
`App` interface (`Encode() ([]byte, error)`, `Merge([]byte) error`). A failed `Encode` must return the error, not an empty snapshot: the round then writes nothing and tries again. It holds no network code; the module does the rounds.

- **`Store` cannot do this yet.** It has no "all rows with their stamps, tombstones included", and no "write this
  row keeping the sender's hlc" for shifts and entries (`PutSession` and `PutEntry` always stamp a new hlc; only
  `PutGig` keeps the sender's). Add what is needed, for example `AllShifts`, `AllEntries`, `AllGigs` and
  `MergeShift`, `MergeEntry`, `MergeGig`, in `SQLiteStore` and in any fake `Store` the tests use. Nothing may
  hard-delete.
- **encode:** every shift, entry and gig, tombstones included, as the schema. Deterministic order (by id), so two
  encodes of the same data are the same bytes and an idle round writes nothing (R8).
- **merge:**
  - Refuse a schema it does not know, writing nothing (see above).
  - Per row, by `id`: keep the one with the higher `hlc` (plain string comparison, the same in every program). Equal
    hlc is the same write: change nothing.
  - A deleted row with the higher hlc wins; a live row with the higher hlc brings the row back. That is a later
    edit and is right.
  - Call `ObserveHLC` for **every** stamp it reads, so the next local stamp is above all of them.
  - Write in one transaction. A failed merge writes nothing and returns an ordinary error, which fails the round
    and is tried again (SPEC.md §5).
  - Merging the same file twice changes nothing; the order of files does not matter.
  - An entry whose shift is missing or deleted is kept as it is: it is not listed (`Entries(shiftID)` asks by
    shift) and it is not an error. Do not delete it.
  - Two open shifts after a merge are expected; `OpenSessions()` already tolerates them and the apps show it.
- **local change notice:** call `MarkChanged()` after the app's **own** edits (`PutSession`, `PutEntry`,
  `DeleteSession`, `DeleteEntry`, the gig link is not an edit of a gig) and **never after a merge** (R8). Put it where
  all writes already pass (the `write` function in `sqlite.go`), with a flag the merge sets, so a merge cannot
  announce itself. A second program writing the same database file (scanin, the review app) is a change this
  process did not make: do not guess. State what you chose and why.
- **Concurrency.** `Device` is for one goroutine and has no lock of its own (`OpenFileStorage` locks
  only the storage file, against a second writer). The apps keep a lock around `Sync`, the
  edits and `Status`. SQLite is opened by several programs on the TUI side (`OpenSQLiteAs`); the adapter must work
  with that, and the doc says what it relies on.

### 2. The phone (`triplog/phone/phone.go` and the Kotlin side)

Sync must never block or slow logging. It is best effort in the background; an entry saved offline is simply
published on a later round.

- **gomobile exposes only simple types.** Keep the module's types behind `phone.go` and expose plain methods, for
  example `SyncSetup(repo, token)`, `SyncJoin(link, token)`, `SyncNow()`, `SyncStatusJSON()`, `SyncLink(baseURL)`,
  `RecoveryRecordJSON()`, `RestoreFromRecordJSON(json, replace)`, `SyncStop()`. Status goes to the screen as a
  JSON `{state, code, names, canReplace, detail, retryAt}` and the screen keys off `code`, not text (SPEC.md §12).
- **Storage of the secret and token.** `Storage` is a three-method interface. The Go side cannot reach the
  Android Keystore, but gomobile lets Kotlin implement a Go interface. Put the sync secret and the token in the
  platform's protected storage; look up now which API is current, because the Jetpack security library has been
  deprecated before. The fallback is `FileStorage` (a 0600 file) in the app's private folder; if you choose it, say
  what it protects against and what it does not (malware, a rooted phone, backups, SPEC.md §10), and exclude it
  from Android backup.
- **When it syncs.** At least: when the app opens, after a Save settles (wait out the 6 s Undo bar before
  `MarkChanged`'s round, or a removed entry is published and then removed again; both are correct, but choose),
  and when the app goes to the background. Decide with the owner whether to add a periodic job; it is not
  needed for a first release. Every round starts only when online and respects a rate limit's `retryAt`.
- **Android specifics:** the `INTERNET` permission; a timeout on the HTTP client; the phone's clock may be wrong,
  and the hlc already tolerates that (it never goes back), so do not "fix" it; the sync link can arrive by share
  or paste, so give the screen a way to paste it.
- **The screen** (plain views, as now): a Sync entry in the ☰ menu with set up (repository `owner/name`, token
  limited to that repository with "Contents: Read and write", warn if public), show the link to copy for the other
  device, join from a link, the status line, save and restore a recovery record (restoring on a device that is
  set up needs the owner's confirmation, then `replace`), and "Replace this device's file" only when `canReplace`.
  Say on that screen that the package is not independently security-reviewed.
- **Words:** the screen says "shift". The glossary has the other words.

### 3. The TUI (after the phone)

The same adapter. Add `triplog sync setup | join <link> | now | status | record` beside the existing flags, the same
secret handling as in the picr-tui brief (hidden prompt, never an argument), and a status line in the UI. The TUI may
sync on start, on exit and on a key; a loop is optional. Do not start it before the phone works.

### 4. Tests

- **The adapter:** a merge is idempotent and independent of the order; the later hlc wins per row; a tombstone
  survives; a newer schema is refused with `ErrStateFromNewerApp` and writes nothing; a foreign schema is an ordinary
  error; a gig's local link survives a merge; two open shifts after a merge; every stamp read reaches the clock;
  `MarkChanged` is never called by a merge.
- **Two devices through the module's fake GitHub** (the one the scenarios use), with a shift edited on both, an entry
  deleted on one, and different fields of one entry edited on each (the last writer wins, and both end the same).
- **Break it on purpose,** as the picr-tui brief says: remove the `ObserveHLC` call, the tombstone, the local-link
  rule; some test must fail each time.
- **Cross-device by hand:** one Pixel and the TUI, on a throwaway private repository, with fake data
  (`go run` uses the development database, as `README.md` says).
- Run the phone's Go tests (`go test ./...` in `triplog/phone`) and the Kotlin ones, and say what is not tested
  (nothing here draws the screen).

### 5. Before real data

1. Back up both databases (see "Rules").
2. Set up sync on a **throwaway private repository** with the phone and the TUI. Edit on both, delete an entry on
   one, end a shift on the other, work offline on the phone and come back, and check both end up the same. Watch
   the file size grow.
3. Then set up the real repository from the device with the most data, and join the other with the link. Save a
   recovery record somewhere outside both devices.

## Done means

- deliverd imports the module at a pinned commit, with no `replace` committed, and `phone/android/build-core.sh`
  builds with it on arm64.
- The adapter passes its tests, and the phone and the TUI keep `deviceId`, secret, token and counters across runs.
- Two devices sync through the fake in tests, and the phone and the TUI through a throwaway repository by hand.
- The phone sets up, links, joins, shows status by code, and saves and restores a recovery record.
- Logging never waits for sync, and works with no network.
- The READMEs (triplog, phone, tui, core) say how syncing works, which rows are shared and which are not, where the
  secret and token are kept, that merge is per row, and that the package is not independently security-reviewed.
  The "peer to peer" text is gone.
- Anything the module or the spec does not make clear is written down for the owner, not guessed.

## What is not verified

- **Size.** The format has been checked to 1 MB on real GitHub (SPEC.md §6). A shift-and-entry history grows for
  ever and every device writes all of it each time. Measure the real databases' snapshot size and report it.
- **Sustained rate limiting and expiring tokens** (SPEC.md §6): a phone on mobile data meets both sooner than the TUI.
- **Android:** modernc sqlite on arm64 (`phone/README.md` lists it as unchecked), the secret store, and the HTTP
  calls from inside gomobile. None has run on a phone. The Go package was checked on Linux only.
- **The adapter's merge against real concurrent writers:** several programs open one database file; the tests use
  one process.
- The module's Go code was written beside the JavaScript round logic, so passing its scenarios shows the spec is
  enough to implement the round, not that its prose is free of gaps.
