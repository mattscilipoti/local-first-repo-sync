# reposync-go

The Go implementation of the wire format and the round rules, written from SPEC.md and checked against the same
vectors and scenarios as the JavaScript. Go apps (triplog, the picr terminal app) import it as a module:

```sh
go get github.com/mattscilipoti/local-first-repo-sync/reposync-go@<commit or tag>
```

```go
import "github.com/mattscilipoti/local-first-repo-sync/reposync-go" // package reposync
```

The directory is named for what it holds, in the way Go projects name their per-language libraries (`grpc-go`,
`protobuf-go`); tools read the `-go` suffix off and assume the package name `reposync`, so no import alias is
needed. Its tags carry the directory: `reposync-go/v0.3.0`. It was written first to prove the spec can be implemented
in Go without reading the JavaScript, and it was not designed as an API, so **expect the exported names to change
before 1.0**; pin a commit or a tag. It is **not independently security-reviewed**, and it uses only the standard
library (Go 1.27).

Run it: `cd reposync-go && go test ./...`

| File | What it is |
| --- | --- |
| `format.go`, `names.go` | SPEC.md §2 to §5: key and key check (HKDF-SHA-256), `Seal` and `Open`, the five read outcomes. |
| `github.go` | SPEC.md §6: the GitHub calls (verify, list with ETag, download by blob sha, write own file). |
| `device.go` | The round (R1 to R14) and the status table of SPEC.md §12. Single goroutine; an app adds its own lock and timer. |
| `record.go` | SPEC.md §7 and §8: `SyncLink`, `BuildRecoveryRecord`, `ParseRecoveryRecord` (R9, R10) and `JoinFromRecord` with its refusals. JSON only. |
| `storage.go`, `persist.go` | Storage across restarts: the `Storage` interface, `MemoryStorage`, `FileStorage` (one 0600 JSON file, replaced atomically, one writer at a time through `lock_*.go`), and `OpenDevice`, which restores the device id, connection and highest counters. `Disconnect`. Same keys and shapes as the JavaScript package. |
| `toy.go` | The toy app of `test-scenarios/README.md`: a set of strings, merged by union. |
| `storage_test.go` | Restarts: id kept, connection and counters restored, rollback still noticed, secret made by `Connect` survives a failed first round, damaged stores, file modes. |
| `record_test.go` | The record and link: every refusal and its code, restoring, and links that round trip. |
| `format_test.go` | Every positive and negative vector in `test-vectors/v2.json`. |
| `reposynctest/` | The fake of GitHub, as a package apps import for their own sync tests (`reposynctest.New(repo)`, `Client()`, `Put`, and switches for offline, a rate limit, a refused token, a failing write or download). Its test shows two devices converging through it. It imports nothing from `reposync`. |
| `scenarios_test.go` | The runner for `test-scenarios/rounds-v2.json`, on that fake. |
| `cmd/interop` | One run of a Go device, driven by `test/interop.test.mjs`, which checks the JavaScript package and this reference against one repository. See below. |
| `cmd/demo` | A small terminal app for watching a Go device sync through a real private test repository, and for telling a broken sync from a working one (`--selftest` runs two devices in one process). It refuses a public repository or one whose name lacks "test". See its header comment. |

A `Merge` that cannot read a state because it comes from a newer version of the app returns `ErrStateFromNewerApp`,
having changed nothing: the file is then skipped and reported as `newer-file` (or `own-file-newer`), and the other files
and this device's own writes carry on (SPEC.md §5). Any other error fails the round.

After a rate limit the `Device` sends nothing until the wait is over and reports `Status().RetryAt` (SPEC.md §6, Errors).
It counts the wait in its `Clock`, an interface whose default, `SystemClock`, is the real time, so a test can move time
by setting `d.Clock`. The wait values are in `timings.go`, generated from `shared/timings.json`.

An app supplies its own `App` (`Encode() ([]byte, error)`, its whole state, where an error writes nothing and fails the round as `unexpected`, so a failed read is never published as an empty state; and `Merge`, another device's state) and calls `MarkChanged` after its own
edits and never after a merge (R8). `OpenDevice(appID, app, client, storage)` keeps the device id, the secret, the
token, the highest counters and whether changes are unpublished in a `Storage`, and restores them at the next start; `NewDevice` keeps nothing. The
`FileStorage` file holds the secret and the token: it is created 0600, so keep it out of backups you do not trust,
version control and logs. An app with its own database, or the OS keychain, implements the three-method `Storage`
instead (see `docs/briefs/picr-tui.md`). A failed save does not stop a round; `StorageError()` reports it.

`HasUnpublishedChanges()` and `LastPush()` say what happened to this device's own file, which `Status()` cannot: it
answers for the whole repository. `JoinFromLink(link, replaceConnection)` refuses (`link-replaces-connection`) to
replace a set-up device's connection unless told to.

`OpenFileStorage` allows one writer: a second open fails with `ErrStorageInUse` until `Close` or the process ends.
A command that only looks uses `OpenFileStorageReadOnly`. Do not take your own lock on `<path>.lock`: it would
collide with this one.

## Checking against the JavaScript

`node --test test/interop.test.mjs` serves the JavaScript fake GitHub over HTTP (`test/serve-fake.mjs`), runs a
JavaScript device in-process and a Go device (`cmd/interop`, built on the fly) against it, and checks that a file
one writes the other reads, that the Go device keeps counting from its own file across separate runs (R11), that
neither writes on an idle round (R8), and that both give the same status code and file names (SPEC.md §12) and the
same refusal (R5), and that a Go device restarted from its storage file carries on, and that JavaScript can take over
that same storage and keep counting. It needs Go 1.27; without it the tests are skipped (`REQUIRE_GO=1` makes that a failure). The Go
side carries the state as opaque bytes, because the two apps' data models differ and the format never looks inside.
These run against the fake. `npm run test:github` (`test/real-github-go.test.mjs`) runs the same pairing against real
GitHub, in a private test repository: it needs `REPO_SYNC_TEST_REPO` and `REPO_SYNC_TEST_TOKEN`, and is opt-in.

Not covered here: locking and timers (an app adds its own), two real processes contending for one storage file (the test opens it
twice in one process; the Windows lock has never run), the readable
text form of a record that the JavaScript also accepts (it is an app's convenience, not in SPEC.md §8), the retrieval
check and reminder (not part of the wire contract either), and any user interface.
