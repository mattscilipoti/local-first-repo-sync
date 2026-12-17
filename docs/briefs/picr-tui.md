# Brief: sync the picr terminal app through a GitHub repository, in Go

Written for: the AI session (and the owner) working on the Go picr terminal app (TUI) in the `deliverd`
repository. This repository keeps a copy as the record of what was handed over.

picr's data lives on one device. This brief is about syncing it the way [the picr-web brief](picr-web.md) does:
each device publishes its whole state, encrypted, as one file in a private GitHub repository the owner controls,
and merges the other devices' files. Devices need not be online together, and there is no server.

**There is no Go package.** The JavaScript package (`RepoSync`) cannot be imported from Go. What exists for Go is
the wire format: [SPEC.md](../../SPEC.md) and the vectors in `test-vectors/v2.json`. The TUI implements that
format itself, in Go. So this brief is larger than the web one: the TUI writes the sync round as well as the
adapter to its own data.

Read this brief, then SPEC.md in full (§1 merge, §2 names, §4 key, §5 file and counter, §6 GitHub, §7 link, §8
recovery record, §9 acceptance list, §12 status codes). SPEC.md and the vectors are the authority where this brief is unclear.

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

### 1. The format, in Go, checked against the vectors first

A package, for example `internal/reposync/format`, with no network and no picr types:

- `field(s)`, the key and the key check (HKDF-SHA-256, SPEC.md §4), `Seal` and `Open` of a file (§5), and the five
  read results `ok`, `malformed`, `newer`, `wrong-key`, `damaged`.
- A test that loads `test-vectors/v2.json` (copy it into the repository with the commit it came from noted; do not
  edit it) and reproduces **every positive vector byte for byte** and gives the stated outcome for **every
  negative one**. Do this before anything else. The IV is random in use, so the positive vectors need a seam that
  lets a test supply the IV; SPEC.md §5 (R14) says how, and that the default must be `crypto/rand`. Each positive
  vector also gives `payloadHex` (counter then state), so a failure can be found step by step.
- Go's `crypto/hkdf` (Go 1.24 and later), `crypto/aes` and `crypto/cipher` are enough; no third-party crypto.
  Look up the latest Go version and use it.
- The secret is used as its UTF-8 text, never decoded from base64 (SPEC.md §4).
- A counter is 8 bytes big-endian and must stay at or below 2^53 - 1 (a larger value is `malformed`).

### 2. The GitHub transport

A second package, `internal/reposync/github`, using `net/http` with the headers in SPEC.md §6. It does verify,
list (with the `ETag`), download by **blob sha** (not the contents API: it changes bytes, SPEC.md §6), check the
downloaded bytes against the sha (every positive vector has a `githubContent` and `blobSha` to test the decoding and
the sha), and write own file with the stale-sha retry. Note the empty-repository cases
(`404` on list, `409` on commits).

Test it against `httptest.Server` that behaves as SPEC.md §6 describes. Real GitHub is checked by hand (below).
`test/transport-contract.test.mjs` in this repository is the list of behaviours a transport must show; mirror it.

### 3. The round

The logic that makes the rules hold. Each line names the rule it protects; SPEC.md §9 is the acceptance list and
**every item on it needs a Go test**, and the scenarios are the shortest way to get most of them:

- Only ever write this device's own file (R1). The `deviceId` is 8 random bytes as 16 hex digits, kept for life.
- Write only when local state changed since the last write, or this device has no file yet. An idle poll writes
  nothing, and merging a remote file does not cause a write (R8).
- Counter: write `max(written, read from own file) + 1`, reading the device's own file first (R11). Remember the
  highest counter seen per device and report a lower one as a rollback; an equal one is not (R12).
- Never overwrite this device's file when it is `malformed`, `newer`, `wrong-key` or `damaged` (R3).
- No secret and the directory already holds files: refuse to create one; the user must give a link or recovery
  record (R5). Creating a secret is an explicit user action (R6), and the directory is listed again just before
  the first write (R7).
- A device that took its secret from a link or record, has no file, has read no other device's file, and finds a
  file `wrong-key` does not write its first file (R13).
- Remember unusable files by sha and do not download them again until the sha changes.
- A `409` or `422` on write: list, merge, retry once; if that fails, stop until the next round (R4).

### 4. The adapter to picr's data

Like the web adapter, with the same three jobs, in Go:

- **encode:** all routes, deleted ones included, and settings with their stamps, as the agreed schema.
- **merge:** refuse a schema it does not know (write nothing); per route keep the later `updatedAt`; per settings
  field keep the later stamp; advance the local clock past every stamp it reads; idempotent and independent of the
  order. A tombstone survives a merge.
- **local change notice:** raised after the TUI's own edits, never after a merge.

Put it where the TUI's storage is, so the storage is written in one transaction if it supports that.

### 5. The interface

- **Setup:** `picr sync setup`: repository `owner/name` and a fine-grained token limited to that repository with
  "Contents: Read and write". Read the token from a hidden prompt or from the environment, never from an argument.
  Warn when the repository is public.
- **Start sync (first device):** generate the secret (16 random bytes from `crypto/rand`, base64url without
  padding; the user never chooses it, R2), an explicit confirmation (R6), then print the link (§7) for the other
  devices. The link carries the key, so say so.
- **Join:** `picr sync join <link>`, which accepts the link from the picr-web app too (the `#` fragment form), then
  asks for this device's own token.
- **Status:** one line per state, driven by the code, not by text. SPEC.md §12 lists every code and the order in
  which `status()` chooses one; implement that table exactly. The wording is yours; `src/messages.js` has the
  JavaScript defaults to borrow from.
- **Recovery record:** write the §8 record to a file the user chooses (mode 0600) and say plainly to keep it
  outside this machine. Restoring takes the record, refuses an unknown `schema` or `format.version` (R9), and
  derives every parameter from the version alone (R10).
- **Export:** keep the TUI's existing export. It is the owner's backup, and the way in for data from before sync.

### 6. Tests

- Every vector, as in §1 above.
- **The round scenarios:** write a Go runner for `test-scenarios/rounds-v2.json` and pass every scenario. Read
  `test-scenarios/README.md` first; `test/scenarios.test.mjs` is the JavaScript runner to copy from. The runner
  needs a small in-process fake of GitHub (the `httptest` server from §2 plus the scripted behaviour in `host`
  steps) and the toy app (a set of strings, merged by union). The scenarios cover items 2 to 13 of SPEC.md §9 except
  the ones that need a real clock or storage, so add Go tests for those: a returning device keeps its `deviceId`
  and its highest counters across restarts.
- **A cross-language test, once both exist:** a file written by the Go code is read by the JavaScript package, and
  the other way round. Do this by hand first (a throwaway repository, the TUI and picr-web), then, if it is worth
  it, as a script. It is the only check that the two implementations agree beyond the vectors.
- The adapter: idempotent merge, order does not matter, later stamp wins, tombstone survives, unknown schema
  refused.

### 7. Before real data

1. The owner exports from the TUI.
2. Set up sync on a **throwaway private repository** with two devices, ideally the TUI and picr-web. Edit on both,
   delete a route on one, change different settings on each, and check both end up the same.
3. Then set up the real repository, from the device that holds the data, and join the others with the link.

## Done means

- Every positive and negative vector passes in Go, and every item of SPEC.md §9 has a Go test.
- The TUI sets up, starts sync, joins from a link, shows status by code, and saves and restores a recovery record.
- The TUI and picr-web read each other's files through a throwaway repository, by hand.
- The README says how syncing works, where the secret and token are kept, and that the format is not
  independently security-reviewed.
- Anything SPEC.md does not make clear is written down for the owner, not guessed.

## What is not verified

- Behaviour with states much above 1.5 MB, under sustained rate limiting and with expiring tokens (SPEC.md §6).
- No Go implementation of the format has been written yet, so SPEC.md has never been implemented from the text
  alone in Go. If a step above turns out to be underspecified, that is a finding for the owner, not something to
  work around.
