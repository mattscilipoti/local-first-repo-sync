# Brief: triplog moves to reposync-go v0.2.0

Written for: the AI session (and the owner) working on `triplog` in the `deliverd` repository. It follows
[triplog.md](triplog.md), which stays the main brief; this one says what the first feedback changed. This repository
keeps a copy as the record of what was handed over.

You reported two things after starting the adapter. Both are fixed in **`reposync-go/v0.2.0`** (tag on `main`, merge
`4c4b11d`). Nothing else changed in the format, the vectors or the round rules. The package is still experimental and
**not independently security-reviewed**, and its exported names may change before 1.0, so pin the tag.

## What to do

1. **Pin the tag:** `go get github.com/mattscilipoti/local-first-repo-sync/reposync-go@v0.2.0`. If `go.mod` or the
   README names a commit or `v0.1.0`, replace it. No `replace` directive stays committed. The build that runs
   `gomobile bind` must still build for arm64; run it and say if it does not.
2. **Change `Encode`.** `reposync.App` is now:

   ```go
   type App interface {
       Encode() ([]byte, error)
       Merge(state []byte) error
   }
   ```

   Return the error when the state cannot be read (a locked or failing database, a row that will not marshal). The
   round then **writes nothing**, reports status code `unexpected` (with the text in `Detail`), and leaves the change
   pending, so the next round tries again. Remove the workaround that returns a valid empty snapshot on failure:
   it was harmless to merge, but it was also a real, empty, published state, which a device could then read back and
   which hides the failure from the status. Do not swallow the error elsewhere (for example inside a helper that
   returns `[]byte` only).
3. **Show the failure.** The phone's status line already keys off `code`; check that `unexpected` reaches the screen
   and does not read as "synced". A failed `Encode` is the app's bug or a damaged database, not the user's to fix, so
   say "sync failed, your entries are safe on this phone" in the app's words, and keep the `Detail` for a log.
4. **Use the exported fake for the tests you could not write.** It is the package
   `github.com/mattscilipoti/local-first-repo-sync/reposync-go/reposynctest`:
   - `fake := reposynctest.New("owner/name")`; give every device `fake.Client()` and `reposynctest.Token`
     (a made-up token, not a secret);
   - `fake.Put(dir, name, bytes)` stores a file as another device would have; `fake.File`, `fake.Names(dir)`,
     `fake.Dirs()` read what is stored; `fake.Requests()` and `fake.Listings()` say what a round did, and
     `fake.ClearRequests()` starts a fresh count;
   - switches: `Offline`, `RateLimited`, `ReadOnly`, `FailPut` and `FailGet` (a `Failure{Status, Times}`),
     `OnListing` with `OnListingNth` (another device writes between this device's listing and its write), and
     `ClearCommits()` for a repository with no commits;
   - `reposynctest/fake_test.go` in the module is a worked example of two devices joining by the link and
     converging; read it before writing yours. Its `ToySet` (`reposync.NewToySet`) is the test app there; yours is
     the real adapter over a temporary database.
5. **Write the tests the earlier brief asked for**, now that a round can run:
   - **Two devices through the fake:** a shift edited on both, an entry deleted on one, and different fields of one
     entry edited on each; both end the same, and the last writer by `hlc` wins per row.
   - **A failed `Encode`** (a store that returns an error once): no file is written, status is `unexpected`, and the
     next round publishes.
   - **Break it on purpose,** for each of these, remove the line in your adapter and check that some test fails, then
     put it back: the call to `ObserveHLC` for every stamp read; the tombstone in `encode`; the rule that keeps a
     gig's local shift link across a merge; `MarkChanged` never being called by a merge (R8: an idle second round
     writes nothing; check `fake.Requests()` for a `PUT`). A rule no test notices is a rule nobody checks.
   - **R8 after a merge:** device B merges A's file, runs another round, and sends no `PUT`.
6. **Say what is not covered.** The fake cannot show real rate-limit behaviour, expiring tokens, or how the phone
   behaves on a mobile network; those stay for the hand test on a throwaway private repository.

## What did not change

- Everything in [triplog.md](triplog.md): the snapshot schema `triplog-sync/1` with `shift`, the decisions, the
  phone and TUI sections, and "Before real data".
- `ErrStateFromNewerApp` from `Merge`, `MarkChanged`, `OpenDevice`, `Storage` and the status codes.

## Rules (unchanged)

- Do not edit this repository from deliverd. If the fake lacks a switch you need, or `Encode`'s contract is unclear,
  stop and describe it for the owner.
- Ask before anything outward-facing. Never put a real token, sync secret or recovery record in a file, test, log,
  commit, command-line argument or the conversation.

## Done means

- deliverd pins `reposync-go/v0.2.0`, builds the Android core with it, and its Go tests pass.
- `Encode` returns its error everywhere, and no code path turns a failure into an empty snapshot.
- The two-device test, the failed-`Encode` test, the R8 test and the break-it checks exist and pass.
- The phone shows `unexpected` as a failure, not as synced.
