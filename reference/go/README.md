# Go reference

A second implementation of the wire format and the round rules, in Go, written from SPEC.md and checked against
the same vectors and scenarios as the JavaScript. It exists to prove the spec can be implemented in Go without
reading the JavaScript, and to give the Go picr app something to copy from. It is **not a published library**, it
is **not independently security-reviewed**, and it uses only the standard library (Go 1.27).

Run it: `cd reference/go && go test ./...`

| File | What it is |
| --- | --- |
| `format.go`, `names.go` | SPEC.md §2 to §5: key and key check (HKDF-SHA-256), `Seal` and `Open`, the five read outcomes. |
| `github.go` | SPEC.md §6: the GitHub calls (verify, list with ETag, download by blob sha, write own file). |
| `device.go` | The round (R1 to R14) and the status table of SPEC.md §12. Single goroutine; an app adds its own lock and timer. |
| `record.go` | SPEC.md §7 and §8: `SyncLink`, `BuildRecoveryRecord`, `ParseRecoveryRecord` (R9, R10) and `JoinFromRecord` with its refusals. JSON only. |
| `toy.go` | The toy app of `test-scenarios/README.md`: a set of strings, merged by union. |
| `record_test.go` | The record and link: every refusal and its code, restoring, and links that round trip. |
| `format_test.go` | Every positive and negative vector in `test-vectors/v2.json`. |
| `scenarios_test.go` | The runner for `test-scenarios/rounds-v2.json`, with its own fake of GitHub. |
| `cmd/interop` | One run of a Go device, driven by `test/interop.test.mjs`, which checks the JavaScript package and this reference against one repository. See below. |

An app supplies its own `App` (encode its whole state, merge another's) and calls `MarkChanged` after its own
edits and never after a merge (R8). A Go app should keep `deviceId`, the secret, the token and the highest counters
somewhere durable; this reference keeps them in memory, because where they live is the app's choice
(see `docs/briefs/picr-tui.md`).

## Checking against the JavaScript

`node --test test/interop.test.mjs` serves the JavaScript fake GitHub over HTTP (`test/serve-fake.mjs`), runs a
JavaScript device in-process and a Go device (`cmd/interop`, built on the fly) against it, and checks that a file
one writes the other reads, that the Go device keeps counting from its own file across separate runs (R11), that
neither writes on an idle round (R8), and that both give the same status code and file names (SPEC.md §12) and the
same refusal (R5). It needs Go 1.27; without it the tests are skipped (`REQUIRE_GO=1` makes that a failure). The Go
side carries the state as opaque bytes, because the two apps' data models differ and the format never looks inside.
Run against the fake, not real GitHub.

Not covered here: restarts of one long-lived process (separate runs are checked by the interop test), the readable
text form of a record that the JavaScript also accepts (it is an app's convenience, not in SPEC.md §8), the retrieval
check and reminder (not part of the wire contract either), and any user interface.
