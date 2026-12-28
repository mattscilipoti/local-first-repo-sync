# Brief: sync the picr terminal app through a GitHub repository, in Go

Written for: the AI session (and the owner) working on the Go picr terminal app (TUI) in the `deliverd`
repository. This repository keeps a copy as the record of what was handed over.

picr's data lives on one device. This brief is about syncing it the way [the picr-web brief](picr-web.md) does:
each device publishes its whole state, encrypted, as one file in a private GitHub repository the owner controls,
and merges the other devices' files. Devices need not be online together, and there is no server.

**There is no Go library to import, but there is a Go reference to copy from.** The JavaScript package
(`RepoSync`) cannot be used from Go. What exists for Go is the wire format ([SPEC.md](../../SPEC.md) and the vectors
in `test-vectors/v2.json`) and [`reposync-go/`](../../reposync-go/), written from that spec: the format, the
GitHub calls, the round rules (R1 to R14) and the status table, standard library only. It passes every vector and
all 24 round scenarios (`cd reposync-go && go test ./...`), so the spec is known to be implementable in Go. It was
checked at commit `9530641`; **copy from the commit the owner names, and note it** in a comment beside the copy.

It is a reference, not a published library, and not independently security-reviewed. It does not import any
picr code and has no locking or timers; its persistence is a small `Storage` interface with a file implementation. So the TUI's work is to **adapt it to picr**: copy it into
`internal/reposync/` (or similar), connect it to picr's data and storage, and add what a real app needs. The JavaScript
is still there to read, but the Go reference is the closer model.

> **Update 2026-12-21 (owner): import it, do not copy it.** The Go code is now a module,
> `github.com/mattscilipoti/local-first-repo-sync/reposync-go` (it was `reference/go`), which apps import at a pinned
> commit; [the triplog brief](triplog.md) says how. Where this brief says "copy" a file, read "import the module and
> use what it exports", and run your own tests against the module's fake and scenarios. This brief's text has not
> been rewritten for that yet; where the two disagree, the triplog brief's "The Go module" section wins.

Read this brief, then `reposync-go/README.md`, then SPEC.md in full (§1 merge, §2 names, §4 key, §5 file and
counter, §6 GitHub, §7 link, §8 recovery record, §9 acceptance list, §12 status codes). SPEC.md and the vectors are
the authority where this brief or the reference is unclear.

## Rules for this session

- **Do not edit this repository's spec, vectors or JavaScript from deliverd.** If SPEC.md is unclear or wrong, stop
  and describe what is needed; the owner changes it in `local-first-repo-sync`. Never edit a vector.
- Ask before anything outward-facing: pushing, creating repositories, changing GitHub settings.
- Never put a real token, sync secret or recovery record in a file, test, log, commit, command-line argument or the
  conversation.
- The format is experimental and **not independently security-reviewed**. Say so wherever the TUI describes
  syncing. Do not claim it is safe for sensitive data.
- **Never invent a format variation.** If the Go code and the vectors disagree, the Go code is wrong.

## Decisions for the owner before starting

These are stored or permanent, so settle them first.

- **`appId`: `picr`.** It is part of the key and cannot change without a migration (SPEC.md §2). It must be the
  same as picr-web's, so the TUI and the web app read each other's files.
- **Repository and project.** The same as picr-web (a private repository for picr alone, or a shared one such as
  `deliverd-data` with project `picr`). They must match, or the two apps never meet. Each project has its own key.
- **The state schema, shared with picr-web.** picr-web proposes
  `{"schema":"picr-sync/1","routes":[...],"settings":{"values":{...},"stamps":{...}}}` as UTF-8 JSON, with deleted
  routes kept as tombstones. **Decide whether the TUI's data is the same data** (routes and settings). If it is,
  the Go code reads and writes that exact schema and merges by the same rules; the picr-web brief's merge section
  is the specification of those rules. If the TUI holds different data, this brief cannot be finished until the
  owner says what is shared. The two apps' timestamps (`updatedAt`, the hybrid logical clock stamps) must sort the
  same way in both languages.
- **How the TUI stores secrets.** The sync secret and the GitHub token are needed on every run. Choose where they
  live (the OS keychain, or a file with mode 0600 outside the repository and the project folder) and never take
  them from command-line arguments, which show in process lists. Say in the README what the choice protects
  against and what it does not (malware on the device, SPEC.md §10).
- **Whether the TUI runs a background loop**, or syncs only on start, on exit and on a key press. A one-shot
  `picr sync` command is the smallest useful version and is enough for the first release.

## What to build

Start from `reposync-go/`. Steps 1 to 3 below say what each file already does and what the TUI must still add
or check; step 1 comes first because the vectors are the authority and everything else depends on them.

### 1. The format: copy `format.go` and `names.go`, and check them against the vectors first

- **Copy** `reposync-go/format.go` and `names.go` (key and key check by HKDF-SHA-256, `Seal` and `Open`, the five
  read results `ok`, `malformed`, `newer`, `wrong-key`, `damaged`). Do not rewrite them: the point of the
  reference is that these bytes are already right.
- **Copy `format_test.go`** and the vectors it loads (`test-vectors/v2.json`, with the commit it came from noted;
  never edit it). It reproduces every positive vector byte for byte and gives the stated outcome for every negative
  one. Run it before anything else, in the TUI's own repository, so a copying slip shows at once.
- `Seal` takes the IV as an argument so the vectors can fix it. **R14:** a real write uses fresh bytes from
  `crypto/rand` every time. In the reference only `Device` makes the IV, and it is an unexported field. Keep it so:
  the TUI must not offer a way to set it.
- The reference needs Go 1.24 or later (`crypto/hkdf`); it is on 1.27. Look up the latest Go release when the TUI's
  `go.mod` is set.

### 2. The GitHub transport: copy `github.go`

It has verify, list with the `ETag`, download by **blob sha** (never the contents API, which changes bytes, SPEC.md
§6), the check of the downloaded bytes against the sha, and the write of the device's own file. Things to check or
add in the TUI:

- It uses `net/http` with a `*http.Client` you give it. Set a timeout; the reference leaves it to the caller.
- Its errors carry the stable codes of SPEC.md §12 (`Error.Code`). Keep them.
- The reference's own tests use a fake GitHub. `npm run test:github` in this repository also runs it against real
  GitHub (see section 7); the TUI's copy needs the same kind of check for its own changes.
- `test/transport-contract.test.mjs` is the list of behaviours a transport must show.

### 3. The round: copy `device.go`, then add what an app needs

`Device` is the whole round (R1 to R14) and `Status()` is the §12 table. Copy it with `toy.go` left behind. What the
reference does **not** do, and the TUI must:

- **Choose where state lives.** `OpenDevice` keeps `deviceId`, the secret, the token and the highest counters in a
  `Storage` (`storage.go`) and restores them at start. `FileStorage` is a 0600 JSON file; if the TUI has its own
  database or uses the keychain (see "How the TUI stores secrets" above), implement the three-method `Storage`
  over it instead. A returning device keeps its `deviceId` so it replaces its own file, and keeps its highest
  counters so it can still report a rollback (R12); losing the counters never causes a false rollback, but it
  can miss one. `OpenFileStorage` allows one writer (`ErrStorageInUse`); close it when done, and use
  `OpenFileStorageReadOnly` for a command that only looks. A `Storage` of your own needs the same guarantee.
- **Lock and schedule.** `Device` is for one goroutine. If the TUI runs a background loop, put one lock around
  `Sync`, the edits that call `MarkChanged`, and `Status`. R8 still holds: an idle poll writes nothing.
- **Connect the app.** `Device` takes an `App` with `Encode() ([]byte, error)` and `Merge([]byte) error` (an error writes nothing and fails the round). Section 4 below is
  picr's. Call `MarkChanged()` after the TUI's own edits and **never after a merge** (R8).
- **Check what you copied still holds.** The reference's rules, for the TUI to keep:
  - Only this device's own file is ever written, and nothing is ever deleted (R1).
  - The counter written is `max(written, read from own file) + 1` (R11); a lower one from another device is a
    rollback and an equal one is not (R12).
  - An own file that is `malformed`, `newer`, `wrong-key` or `damaged` is never overwritten, except by
    `ReplaceOwnFile` after the user chose it, and never for `newer` (R3).
  - With no secret and files already in the directory, refuse to make one (R5); making one is an explicit user
    action (R6), with a re-list before the first write (R7).
  - A device with a given secret, no file of its own, no other file read and a `wrong-key` file writes nothing
    (R13).
  - A file found unusable is remembered by sha and not downloaded again until the sha changes.
  - A `409` or `422` on write: list, merge, retry once; if that fails, stop until the next round (R4).
- **Known limits of the reference.** When the device's own file is unreadable it cannot read its counter, so the
  counter its replacement carries is not specified (SPEC.md does not say either).

### 4. The adapter to picr's data

Like the web adapter, with the same three jobs, in Go:

- **encode:** all routes, deleted ones included, and settings with their stamps, as the agreed schema.
- **merge:** refuse a schema it does not know, writing nothing: return `ErrStateFromNewerApp` for picr's schema at a version newer than this build reads, and an ordinary error for anything else; per route keep the later `updatedAt`; per settings
  field keep the later stamp; advance the local clock past every stamp it reads; idempotent and independent of the
  order. A tombstone survives a merge.
- **local change notice:** raised after the TUI's own edits, never after a merge.

**Changing the schema later: two releases**, the same as picr-web (see its brief): first a build that *reads* the new
schema and still *writes* the old one, then, once the devices that matter run it, a build that writes the new one.
`ErrStateFromNewerApp` is the backup for the device that was missed: its file is skipped and reported as "update
the app" (SPEC.md §5), and the TUI keeps working with the rest. It is not a way to skip the two releases.

Put it where the TUI's storage is, so the storage is written in one transaction if it supports that.

### 5. The interface

- **Setup:** `picr sync setup`: repository `owner/name` and a fine-grained token limited to that repository with
  "Contents: Read and write". Read the token from a hidden prompt or from the environment, never from an argument.
  Warn when the repository is public.
- **Start sync (first device):** `Device.Connect` with no secret generates it (16 random bytes from `crypto/rand`,
  base64url without padding; the user never chooses it, R2); the TUI asks for an explicit confirmation first (R6),
  then prints `SyncLink(...)` (§7) for the other devices. The link carries the key, so say so.
- **Join:** `picr sync join <link>` calls `JoinFromLink`, which refuses (`link-replaces-connection`) to replace another key unless
  the user confirms, and accepts the link from the picr-web app too (the `#`
  fragment form; the interop test checks both directions), then asks for this device's own token.
- **Status:** one line per state, driven by the code, not by text. SPEC.md §12 lists every code and the order in
  which `status()` chooses one; implement that table exactly. The wording is yours; `src/messages.js` has the
  JavaScript defaults to borrow from.
- **Recovery record:** `reposync-go/record.go` has `BuildRecoveryRecord`, `ParseRecoveryRecord` and `JoinFromRecord`;
  copy it with `record_test.go`. Write the record (`JSON()`) to a file the user chooses (mode 0600) and say plainly
  to keep it outside this machine. Restoring refuses an unknown `schema` or `format.version` as
  `record-unsupported` (R9) and a record that contradicts its version as `record-invalid` (R10); both codes are in
  SPEC.md §12. A record for a device that already syncs with another key is refused (`record-replaces-connection`)
  unless the user confirmed it. The reference reads and writes the JSON record only; the JavaScript also accepts a
  readable text form, which is an app's convenience and not in SPEC.md.
- **Export:** keep the TUI's existing export. It is the owner's backup, and the way in for data from before sync.

### 6. Tests

- Every vector, as in section 1.
- **The round scenarios:** copy `reposync-go/scenarios_test.go` and run `test-scenarios/rounds-v2.json` (copy it,
  with its README, with the commit noted). It holds its own fake GitHub and the toy app, so it runs unchanged against
  the copied `Device`. Pass every scenario. Also copy `storage_test.go` (restarts: id, connection and counters kept) and, if you implement
  `Storage` yourself, run the same checks against it. Add tests for the locking, if there is a loop.
- **Break it on purpose.** The scenarios once missed that removing the R3 guard (never overwrite an unreadable own
  file) still passed; that was fixed by giving the device a local edit in those scenarios. For each rule you rely on,
  remove its line in the copy and check that some scenario fails. A rule no test notices is a rule nobody checks.
- **A cross-language test:** this repository already checks the JavaScript package against the Go reference through
  one fake repository (`test/interop.test.mjs`, `reposync-go/cmd/interop`). The TUI's copy should run the same kind of
  check against picr-web once both use the picr schema: adapt `cmd/interop` to carry picr's real state, and do it by
  hand first against a throwaway private repository on real GitHub, since only that checks the real host.
- The adapter: idempotent merge, order does not matter, later stamp wins, tombstone survives, unknown schema
  refused.

### 7. Before real data

1. The owner exports from the TUI.
2. Set up sync on a **throwaway private repository** with two devices, ideally the TUI and picr-web. Edit on both,
   delete a route on one, change different settings on each, and check both end up the same.
3. Then set up the real repository, from the device that holds the data, and join the others with the link.

## Done means

- The copied format code passes every positive and negative vector, and the copied scenarios pass, in the TUI's
  repository.
- Every item of SPEC.md §9 has a Go test, either a scenario or one of the TUI's own.
- The TUI keeps `deviceId`, secret, token and counters across runs.
- The TUI sets up, starts sync, joins from a link, shows status by code, and saves and restores a recovery record.
- The TUI and picr-web read each other's files through a throwaway repository, by hand.
- The README says how syncing works, where the secret and token are kept, and that the format is not
  independently security-reviewed.
- Anything SPEC.md or the reference does not make clear is written down for the owner, not guessed.

## What is not verified

- Behaviour with states much above 1.5 MB and with expiring tokens (SPEC.md §6). Rate limits are handled by the
  rules in §6 but no real one has been triggered.
- The Go reference was written with the JavaScript round logic open beside it, so passing the scenarios shows that
  the spec, the vectors and the scenarios are enough to implement the round in Go; it does not show that the prose
  alone would have been. If a step turns out to be underspecified, that is a finding for the owner, not something
  to work around.
- The reference was checked against real GitHub on 2026-12-18 (`npm run test:github`, a private test repository,
  commit `2a9454d`): a file the JavaScript writes the Go reads and the reverse (GitHub's wrapped base64, the blob
  download, the stale-sha refusal), a device starting sync, a state of about 80 KB, and a Go device restarted from its
  storage file with no token that replaces its own file at counter 2 and is then taken over by JavaScript at
  counter 3. It was checked against the JavaScript with opaque state, not picr's real data.
- Still unchecked on real GitHub: states much above 1.5 MB from Go, a real rate limit, expiring tokens, and a
  repository with no commits for Go (the JavaScript side has that check). Two processes on one store, and
  concurrency within one, are not exercised anywhere.

## Rate limits

The Go `Device` waits by itself after a rate limit: `Sync` sends nothing until the wait is over, and
`Status().RetryAt` says when (SPEC.md §6, Errors). The wait is the time GitHub gave (`Error.RetryAfter`, when
`RetryAfterStated`), else 1 minute doubling to 15, and never over an hour; the numbers are in
`reposync-go/timings.go`, generated from `shared/timings.json`. The TUI only has to show the status and keep
calling `Sync` as usual. The device counts the wait in its `Clock`, which defaults to the real time (`SystemClock`);
set `d.Clock` to your own to test it. No real rate limit has been triggered, so this is checked against the fake host only.
