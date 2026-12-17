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
| `toy.go` | The toy app of `test-scenarios/README.md`: a set of strings, merged by union. |
| `format_test.go` | Every positive and negative vector in `test-vectors/v2.json`. |
| `scenarios_test.go` | The runner for `test-scenarios/rounds-v2.json`, with its own fake of GitHub. |

An app supplies its own `App` (encode its whole state, merge another's) and calls `MarkChanged` after its own
edits and never after a merge (R8). A Go app should keep `deviceId`, the secret, the token and the highest counters
somewhere durable; this reference keeps them in memory, because where they live is the app's choice
(see `docs/briefs/picr-tui.md`).

Not covered here: restarts (the scenarios do not either), recovery records and links beyond reading one, and any
user interface.
