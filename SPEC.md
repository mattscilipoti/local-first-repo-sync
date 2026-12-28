# local-first-repo-sync: wire format and protocol, version 2 (DRAFT)

**Status: draft for the owner's review. Not implemented by any app yet. This is the first format: there is no earlier
version to read or migrate from (the owner's one existing app moves its data by export and import).** It has not been independently
security-reviewed. Where this draft chooses between options, the choice is marked **Decision** so it can be
changed before the first implementation; after that, a change needs a new format version.

This document is the contract between implementations in different languages (JavaScript in the browser, Go in
a terminal app, Kotlin on a phone). It describes only what crosses the wire: the files in the repository, how
they are encrypted, how a device finds and merges them, and what a recovery record holds. It does not describe
any app's data model, UI or scheduling. The key words MUST, SHOULD and MAY mean what RFC 2119 says. Rules are numbered **R1, R2, ...** where they are
stated, and §9 refers to them.

The authority is the vectors in [`test-vectors/`](test-vectors/): an implementation conforms when it reproduces
every positive vector byte for byte and gives the stated outcome for every negative one. The reference code in
[`reference/format.mjs`](reference/format.mjs) and the independent Python check in
[`test/verify_vectors.py`](test/verify_vectors.py) exist to prove the vectors are implementable from this text.

## 1. Model

- Every device holds the **full data** locally and works with no network.
- Each device publishes **one file holding its whole state**, encrypted, into a private repository the user owns.
- A device MUST only ever write its own file (**R1**). It reads every other device's file and merges it. Devices need not
  be online together. The host sees ciphertext, file names, sizes and commit times.
- The merge is the app's job. The transport requires only that merging states is **idempotent, commutative and
  associative** (a CRDT, or rows keyed by id with last-writer-wins by a hybrid logical clock and tombstones for
  deletes). A snapshot MUST include tombstones; leaving them out lets a deleted record come back.

## 2. Names

| Name | Meaning | Form |
| --- | --- | --- |
| `appId` | Constant compiled into the app. Never entered by the user and never in a link. | `^[a-z0-9][a-z0-9-]{0,39}$` |
| `project` | Path in the repository that holds this app's files. Empty means the repository root. | empty, or `/`-separated segments of `[A-Za-z0-9_.-]+`; no empty segment, `.` or `..`, at most 100 characters |
| `deviceId` | 8 random bytes as 16 lowercase hex digits. Kept by the device for life, so a returning device replaces its own file instead of leaving a stray one. | `^[0-9a-f]{16}$` |
| `secret` | The shared key material. 16 random bytes, base64url without padding (22 characters). | `^[A-Za-z0-9_-]{22}$` |

`project` is the prefix that keeps one app's files apart in a shared repository. The directory that holds the snapshots
is `<project>/devices` (the *devices directory*), or `devices` when `project` is empty. An app SHOULD default
`project` to its `appId`.

The `secret` MUST be generated with at least 128 bits of entropy and never chosen by the user (**R2**); §4 relies on
that. A 22-character value has two unused bits in its last character, so non-canonical encodings exist; they are
harmless because the key is derived from the text.

`appId` is permanent: it is part of the key derivation and the authenticated data. Renaming or forking an app
orphans all its data unless a migration reads with the old `appId` and writes with the new one.

The name of the data repository is not part of the format. Each project picks its own (for example a
`deliverd-data` repository holding `triplog/` and other apps' projects, or one repository per app). Only
`(host, repository, project)` has to match between a device and its recovery record.

A repository either belongs to one app (empty or any `project`) or is shared, with one `project` per app.
**Decision:** both layouts are supported, and the key belongs to one **(repository, project)** pair: each project has
its own `secret`, so one app's link never decrypts another app's data.

## 3. Repository layout

```
<project>/devices/<deviceId>.bin      (project empty: devices/<deviceId>.bin)
```

Only files whose name matches `^[0-9a-f]{16}\.bin$` are snapshots; anything else in the directory is ignored and
never modified. The path of a file is not secret and is not authenticated by the path itself, which is why §5
binds the context into the encryption.

## 4. Key

```
key = HKDF-SHA-256(
  ikm  = UTF-8 bytes of the secret text,
  salt = UTF-8 "local-first-repo-sync/v2",
  info = UTF-8 "local-first-repo-sync/v2/aes-256-gcm" || 0x00 || field(appId) || field(project),
  L    = 32 bytes)
field(s) = 4-byte big-endian length of UTF-8(s) || UTF-8(s)
```

**Decision:** HKDF replaces v1's PBKDF2. The secret is generated, with 128 bits of entropy, so a slow
password-stretching function adds nothing, and v1's 200 000 iterations cost a phone noticeable time on each
start. The input is the secret's text, not its decoded bytes, so no implementation has to agree on base64 padding.
Putting `appId` and `project` in `info` gives each app and project its own key even if a secret is reused by mistake.

### Key check

```
keyCheck = HKDF-SHA-256(
  ikm  = UTF-8 bytes of the secret text,
  salt = UTF-8 "local-first-repo-sync/v2",
  info = UTF-8 "local-first-repo-sync/v2/key-check" || 0x00 || field(appId) || field(project),
  L    = 4 bytes)
```

**Decision:** every file carries these 4 bytes in the clear. They let a reader tell "wrong secret, app or project"
from "damaged or swapped file" exactly, instead of guessing from how many files failed. The label differs from the
encryption key's, so the two outputs are unrelated. The check reveals 32 bits derived from a secret that has 128
bits (R2), so it does not help anyone guess the secret; it does let an observer see whether two files share a
secret, which their identical `project` already suggests. One file in 2^32 with a wrong secret will match the check
and be reported as `damaged` instead of `wrong-key`; nothing else depends on it.

## 5. File

```
byte 0        format version: 2
bytes 1..4    key check (§4)
bytes 5..16   IV: 12 random bytes, new for every write
bytes 17..    AES-256-GCM ciphertext followed by the 16-byte tag
```

The encrypted **payload** is `counter || state`: an 8-byte big-endian unsigned counter (§5, *Counter*) followed by
the app's state, which is opaque to the transport. Apps SHOULD begin their state with their own schema identifier
and version so a reader can refuse a state it does not understand. The minimum file length is 41 bytes (an empty
state).

Additional authenticated data:

```
aad = 0x02 || keyCheck || field(appId) || field(project) || field(deviceId)
```

This makes a file readable only in the context it was written for: moving it to another project or app, or
copying it under another device's name, fails (negative vectors `wrong-project`, `wrong-app`, `wrong-device`). The
length prefixes keep `("ab","c")` and `("a","bc")` apart (`ambiguity` in the vectors).

### Counter

Each device keeps a counter that only grows, and writes it inside every snapshot. This is what detects an old file
being put back.

- **Writing (R11).** A device writes `counter = max(highest counter it has written or read from its own file) + 1`;
  the first write is 1. It MUST read its own file's counter before writing, so a device that lost its local storage
  never goes backwards. Counters never exceed 2^53 - 1, so every language can hold them exactly; a reader treats a
  larger value as `malformed`.
- **Replacing an unreadable own file (R3, R11).** When the user chooses to replace an own file that is
  `malformed`, `wrong-key` or `damaged`, its counter cannot be read, so the replacement carries
  `(highest counter the device remembers writing or reading for its own file) + 1`, or 1 if it remembers none
  (its storage was cleared too). No clock or other source is used. A device that already saw a higher counter in the
  old file will report a rollback for this device (R12) until the counter passes it; that report is expected
  here, not a sign of replay, and clears by itself.
- **Reading (R12).** A reader remembers the highest counter it has seen for each `deviceId`. When a file shows a
  lower counter it reports a **rollback** for that device and keeps its remembered value. It MAY still merge the
  file, which is harmless (§1), but MUST NOT lower the remembered counter and SHOULD NOT treat the device's file
  as healthy until a higher counter appears. A device that sees its **own** file roll back publishes its current
  state with a higher counter, which repairs it.
- An **equal** counter is not a rollback: two tabs of one device can write the same value. Only a lower one is.
- **Limit.** The memory is local and best effort. A device that has never seen the newer file (a fresh join, or
  one whose storage was cleared) cannot know, and so cannot detect a replay. The check covers the common case of
  an older device that comes back online.

**What this does not stop.** Anyone who can write the repository can still:

- delete a file, or put back an *older valid* file for the same device, because the context is identical. A device
  that already saw the newer counter reports the rollback (R12). For it, merging the old state changes nothing
  anyway (the merge is idempotent and tombstones win). The victims are a device joining fresh, or one that lost
  its storage, that sees only the replayed file, and anyone relying on a file's absence.
- change the version byte (byte 0). It is bound in the authenticated data, but a reader branches on it before it
  can check that, so flipping 2 to 3 makes every device report "update the app" and stop writing. This is an
  availability attack only; an implementation MUST NOT claim tamper detection for byte 0.

**IV.** 96 random bits per write under one key is safe far past any realistic number of writes here (collision
risk stays negligible below about 2^32 writes under one key). A device that writes once a minute for a year is
near 5×10^5.

**Fixed IV in tests (R14).** The positive vectors fix the IV so that the file bytes are reproducible. Every real
write MUST use 12 fresh random bytes from the platform's cryptographic generator, a new set each time. An
implementation therefore needs one place where a test can supply the IV, and its default MUST be that generator
(in Go, `crypto/rand`; the replacement can be an unexported field, or a function variable set only from
`_test.go`). An app MUST NOT replace it. Reusing an IV under one key breaks AES-GCM.

### Reading a file

Read the first byte, then:

| Result | When | What the reader does |
| --- | --- | --- |
| `malformed` | empty, version 0 or 1, version 2 and shorter than 41 bytes, or a counter above 2^53 - 1 | Report as unreadable. Do not overwrite. |
| `newer` | version above 2 | Report "update the app". Never read it as ours, **never overwrite it**. |
| `wrong-key` | the key check differs | Wrong secret, app or project. Report "wrong link or secret" and keep the file. |
| `damaged` | the key check matches, authentication fails | Damage, or a file copied under another device's name. Report "damaged file" and keep it. |
| `ok` | authentication succeeds | Hand the state to the app to merge, and apply R12 to the counter. |

A writer MUST NOT overwrite its own file when that file is `malformed`, `newer`, `wrong-key` or `damaged`, except by an
explicit user choice that says what will be lost (**R3**). This is the rule that stopped a wrong-key incident in
the app this format came from from destroying data. Version 1 is treated as `malformed` because this format has
no earlier version: an app that finds such files (for example from its own pre-v2 code) leaves them alone.

### State from a newer version of the app

The format does not look inside the state, but the app does, and during an upgrade the devices run different
versions of it: a device with the newer version writes a state that an older one cannot read. When an app finds
that a file's state comes from a newer version of the app than its own, it SHOULD say so to the sync, having
changed nothing (JavaScript: `merge` throws `StateFromNewerAppError`; the Go package: `Merge` returns
`ErrStateFromNewerApp`). The device then handles the file as `newer`: it reports "update the app" (§12, row 10, or
row 4 for its own file), does not merge it, remembers it by its `sha` so it is not downloaded again, **never
overwrites it if it is its own (R3)**, and carries on with the other files and with its own writes.

An implementation that instead fails the whole round on such a file stops every older device from merging
anything and from publishing its own edits until it is updated, which is what a mixed-version fleet looks like
for as long as one device is not updated.

**Changing the schema.** An app SHOULD change its state's schema in two releases: first one that *reads* the new
schema and still *writes* the old one, then, once the devices that matter run it, one that writes the new one.
That is the path. The handling above is the backup for the device that was missed; it is not a reason to skip the
planning, because an older device that cannot read a file is out of sync until it is updated. Changes that only
add fields, which a reader ignores, need no new schema identifier.

## 6. Transport: GitHub (the first host)

The format above is host-independent. A *transport* maps list, read and write-own-file onto one host's API. GitHub is
the first; another host needs its own section here and its own checks (sha or etag semantics, size limits, token
scopes) before it is supported. A link or record names its host (`host=github`, the default when absent).

All calls use the REST API with `Authorization: Bearer <token>`, `Accept: application/vnd.github+json` and
`X-GitHub-Api-Version: 2022-11-28`. The token is a fine-grained token limited to the one repository with
*Contents: Read and write*. It stays on the device and is never in a link, a snapshot, a log or a recovery record.

- **Verify**: `GET /repos/{repo}`. Refuse if `permissions.push` is `false`. Warn if the repository is not private.
- **List**: `GET /repos/{repo}/contents/{dir}` where `dir` is `<project>/devices` (or `devices`), sending the last
  `ETag` as `If-None-Match`. `304` means nothing changed and nothing is downloaded. `404` means nothing is
  published yet. Each entry has a `sha`.
- **Download**: `GET /repos/{repo}/git/blobs/{sha}` with the `sha` from the listing, and decode its base64
  `content`. Do not download through the contents API: it serves a file that has no zero byte as text, converted
  from a guessed encoding to UTF-8, in its raw and its JSON forms alike (found 2026-12-15; most small snapshots
  have no zero byte). The `sha` is git's blob id, SHA-1 of `blob <size>\0` followed by the bytes (`<size>` in
  decimal, no padding); a reader SHOULD check the downloaded bytes against it. Skip a file whose `sha` was already
  merged or written by this device.
  - **Decoding `content`.** It is standard base64 (alphabet `A-Za-z0-9+/`, `=` padding) with a `"\n"` after every
    60 characters, the last line included, and `encoding` is `"base64"`; a reader MUST refuse any other
    `encoding` as `unexpected`. Remove all whitespace, then decode strictly. In Go, `base64.StdEncoding` already
    skips `\r` and `\n`, but strip them anyway so the code does not depend on it. Do not use the URL-safe alphabet
    here: it is used only for the secret and the link. Every positive vector carries `githubContent` and
    `blobSha` for this.
  - **Writing `content`.** Send standard base64 with padding and no line breaks (GitHub accepts both).
- **Write own file**: `PUT /repos/{repo}/contents/{dir}/{deviceId}.bin` with JSON `{message, content (base64),
  sha}`; `sha` is the file's current sha and is omitted only when this device has no file yet. Commit message:
  `Sync from device <first 8 hex digits of deviceId>`. On `409` or `422` (the sha was stale, for example another
  tab wrote it) list and merge again, then retry once (**R4**). If the retry also fails, the device gives up until the next round and keeps its local
  state unchanged; it does not retry in a loop. The retry is a write like any other: if the new listing shows that
  the device's own file is now `newer` or unreadable (**R3**), or that its key is in doubt (**R13**), it does not
  write, and its status says why.
- **First join**: a device with no secret for this (repo, project) MUST NOT invent one if the devices directory already
  holds snapshots, because it could not read them and would split the repository into two keys. It must get the
  secret from a link or recovery record (**R5**). Creating a new secret MUST be an explicit user action ("start
  sync"), never automatic (**R6**), and the device MUST list the directory again immediately before its first
  write and abort if a snapshot has appeared (**R7**). The re-list narrows the race between two fresh devices but
  cannot close it (the host does not make two creations conflict), so R6 is the real guard.
- **Doubtful key**: a device that got its secret from a link or recovery record, has no file of its own yet, has
  read no other device's file, and finds at least one other file `wrong-key` MUST NOT write its first file
  (**R13**). (A device that created its secret is covered by R7.) Its key is probably wrong (a mistyped link),
  and a file written under it could be read by no other device and would stay until deleted by hand. It reports
  the doubt (this device's key probably differs) and writes once another device's file reads. A correct link
  can meet this only while the device that shared it has not yet written, and that device writes on its first
  round, so waiting is right.
- **Round**: list, download new files and merge, then write only if local state changed since the last write or
  this device has no file yet. A device that keeps its connection across restarts SHOULD keep "changed since the last
  write" too, or an edit made offline waits for the next one. A device MUST NOT write on an idle poll (**R8**). Pull on start, on becoming visible and when the
  network returns; a poll of about a minute and a write delay of about ten seconds are what the first app uses.
- **Unusable files**: remember a file found `wrong-key`, `damaged`, `malformed` or `newer` by its `sha`, report it, and do
  not download it again until its `sha` changes. Otherwise every poll refetches the same bad file.
- **History** (optional): to read a state as of an older date or commit, list with the contents API's `ref`
  parameter, then download each file by its `sha` as above. A transport without history cannot support "restore as of" recovery.
- **Errors**: `401` token rejected; `404` repository missing or no access; a network failure is "offline", not
  an error to alarm on. **Rate limit**: `403` or `429` with `X-RateLimit-Remaining: 0` (the primary limit, with
  `X-RateLimit-Reset`, epoch seconds) or with a `Retry-After` header (a secondary limit, such as too many writes at
  once, which does not set Remaining to 0). A `429` is always a rate limit. A `403` with neither header is a
  missing permission. GitHub warns that carrying on while limited can get an integration banned, so a device that
  is rate limited SHOULD send no request until the wait is over: the time the host gave (`Retry-After`, else the
  reset time), else 1 minute, doubling for each rate limit in a row up to 15 minutes, and never more than an hour.
  A round that works clears the count. The implementations take these numbers (and the poll interval) from one
  file, `shared/timings.json`, through generated code; this section is the authority, so change it first. Local data is never lost meanwhile (§9.9). Further good practice is already
  part of this format: one request at a time, one write per round, a conditional listing (a `304` does not count
  against the primary limit), and unusable files are not downloaded again.

Other git hosts are assumed to be similar and are out of scope until each is checked.
A repository with no commits at all (created without a README) is common for a first device. There the contents
API answers `404` ("This repository is empty"), which means nothing is published yet, and the commits API answers
`409`, which means no commit at or before any date. The first write makes the first commit.

`test/real-github.test.mjs` checked the calls above against GitHub on 2026-12-15, including a state of about
1.5 MB, and a repository with no commits on 2026-12-16. Behaviour with states much above 1.5 MB and with expiring
tokens is **unverified**. The rate-limit rules above come from GitHub's documentation and are tested against the fake
host only: no real rate limit has been triggered.

## 7. Link

```
<app url or scheme>#repo=<owner/repo>&project=<project>&secret=<secret>[&host=<host>]
```

`project` is omitted when empty and `host` when it is `github`. A link with no `project` means the repository root.
A device already set up with a different (repository, project, `secret`) MUST NOT replace it from a link without the
user's confirmation (`link-replaces-connection`, §12): the old key may exist nowhere else, and without it the files
already in the repository cannot be read.

The link carries the key, so anyone holding it and read access to the repository
can decrypt. It never carries the token or the `appId`. On a phone the same fields can travel in a QR code.

## 8. Recovery record, schema `local-first-recovery/2`

A JSON object the user saves outside the browser, the repository and any AI conversation, for example in a
password manager:

```json
{
  "schema": "local-first-recovery/2",
  "app": "<appId>", "appUrl": "<where the app is>",
  "host": "github", "repo": "<owner/repo>", "project": "<project>",
  "secret": "<secret>",
  "keyGeneration": 1,
  "format": { "version": 2, "kdf": "HKDF-SHA256", "salt": "local-first-repo-sync/v2",
              "cipher": "AES-256-GCM", "ivBytes": 12, "tagBytes": 16, "keyCheckBytes": 4 },
  "createdAt": "<ISO-8601>"
}
```

A reader MUST refuse a record whose `schema` or `format.version` it does not know (**R9**). The `format` fields
are descriptive only: the reader MUST derive every parameter (salt, KDF, cipher, sizes) from `format.version` alone
and never from the record's own `format.salt` or `format.kdf` (**R10**), and MAY refuse a record whose fields
contradict that version. Otherwise a tampered record could redirect key derivation. `keyGeneration` is reserved for
rotation, which this version does not define; it is always `1`. The retrieval check, reminders and backups are not
part of the wire contract; the design notes (§16-§18 of [`docs/design-notes.md`](docs/design-notes.md)) explain them.
The first app's working defaults, which a new app can copy:

- **Retrieval check:** after the record is saved, ask for the characters at 4 random positions of the secret (never
  the whole secret), compared locally and then discarded. It proves the saved copy can be read, not that it is safe.
- **Reminder:** ask again every 90 days until confirmed; the user can snooze for 7 days; an unreadable status counts
  as "never confirmed", so damage cannot switch reminders off. Only these dates are stored, never the secret.
- **Backups:** a plaintext export that restores without the sync secret, carrying its creation date and app version.

## 9. What an implementation must test (the acceptance list)

The round rules (items 2 to 14) also have shared scenarios in [`test-scenarios/rounds-v2.json`](test-scenarios/rounds-v2.json),
which an implementation in any language runs with its own runner (see that folder's README).

Each item names the rules it tests.

1. Every positive and negative vector.
2. Two devices never open together converge; concurrent edits merge.
3. An idle poll downloads and writes nothing; no write loops after merging a remote file (R8).
4. A stale sha (two tabs or processes of one device) recovers with one retry; a second failure ends the round
   without writing (R4).
5. Wrong secret (`wrong-key`), tampered file and swapped file (`damaged`) are reported differently and never
   overwritten (R3).
6. A `newer` file is reported and never overwritten (R3).
7. Two apps sharing one repository in different projects cannot read each other's files and do not touch them (R1).
8. A device with no key refuses to join a repository that already has snapshots (R5); a new secret is created only
   by explicit user action, after a re-list (R6, R7).
9. Offline, token-rejected and rate-limited states are reported distinctly and never lose local data.
10. A recovery record whose `format` contradicts its version is not used to derive anything (R9, R10).
11. Every write carries a counter one higher than the last, including after local storage is cleared (R11). A file
    with a lower counter than one already seen is reported as a rollback and does not lower the remembered value;
    an equal counter is not a rollback (R12).
12. A device that joined with a wrong secret, in a repository whose files all fail its key check, writes nothing
    and reports that its key probably differs; with the right secret it writes on its first round (R13).
13. Two writes of the same state under the same key have different IVs, from the platform's generator by default (R14).
14. A file whose state the app declines as coming from a newer version of the app is handled like a `newer` file:
    reported, skipped without merging, never overwritten if it is this device's own, and it holds back neither the
    other files nor this device's own writes (§5, R3).
15. A link for a different repository, project or key leaves a set-up device's connection unchanged until the user
    confirms (§7).

## 10. Threat model

What each party can do. "Stop" means this format prevents it; the rest is accepted.

| Party | Can read | Can do | Not stopped |
| --- | --- | --- | --- |
| Host (GitHub) | file names, sizes, commit times, ciphertext | delete or withhold files | deletion, version-byte flip; rollback only where R12 can see it |
| Repo reader without the link | same as host | nothing to the data | learning that and when you sync |
| Repo writer without the link | same as host | delete, replay old files, flip byte 0 | deletion and byte 0; replay is reported only by devices that already saw a newer counter (R12); swapping files between names, projects or apps is stopped by the AAD |
| Link holder without the token | plaintext, if they can also read the repository | nothing to the repository | reading |
| Link holder with token | plaintext | write own-device files, delete, replay | all of it |
| Malware or XSS on a device | plaintext, secret and token (a browser app keeps both in one origin, so one XSS yields both) | everything the device can | all of it |

The secret sits in the URL fragment, so it is not sent to servers or logged by them, but it is kept in browser
history and wherever the link is pasted.

## 11. Open decisions

1. Repository growth: every write is a new commit holding a whole-state blob, and git keeps them all. Needs a plan
   for history pruning (rewriting or recreating the repository; the contents-API `sha` is a blob sha, so the
   "already merged" skip survives a rewrite) and for compacting tombstones, which §1 keeps forever.
2. Rotation and `keyGeneration` semantics (design notes §16, stage 4, as revised by §17).
3. Whether `deviceId` should be registered somewhere so a lost device's file can be named in the app.
4. Maximum state size and what to do beyond it (needs a real-repository test).

## 12. Status and error codes

An implementation reports what it found as a **code**, so an app can show its own words, in its own language, and
so two implementations (and their tests) can agree on what happened. The codes and the rule for choosing one are
part of the contract. The **wording is not**: every message in `src/messages.js` is only a default. A code never
changes meaning; a new meaning gets a new code. `test/status-codes.test.mjs` checks this table against the
reference implementation.

### Operation errors

Reported when the user asks for something and it is refused or fails. The operation did nothing.

| Code | Meaning |
| --- | --- |
| `invalid-repo` | The repository is not `owner/name`. |
| `invalid-project` | `project` breaks the §2 form. |
| `invalid-token` | The token does not look like a GitHub token. |
| `repo-has-data` | The devices directory holds snapshots and this device has no secret for them (R5), or a device that created its secret found another device's file before its first write (R7). |
| `link-replaces-connection` | Joining from a link would replace this device's existing (repository, project, secret) and the user has not confirmed. |
| `record-unsupported` | A recovery record with a `schema` or `format.version` this implementation does not know (R9). |
| `record-invalid` | A recovery record that is known but malformed, or whose fields contradict its version (R10). |
| `record-wrong-app` | A recovery record whose `app` is not this app's `appId`. |
| `record-replaces-connection` | Restoring a record would replace this device's existing (repository, project, secret) and the user has not confirmed. |

### Round errors

A round (§6) that fails sets one of these. `status()` reports it with state `offline` for `network` and `error` for
the rest. A later successful round clears it. Local data is never lost (§9.9).

| Code | Meaning |
| --- | --- |
| `network` | The host could not be reached. |
| `token-rejected` | HTTP 401. |
| `rate-limited` | HTTP 403 or 429 with `X-RateLimit-Remaining: 0`, HTTP 403 with `Retry-After`, or any HTTP 429 (§6, Errors). |
| `forbidden` | Any other HTTP 403. |
| `not-found` | HTTP 404 on a call other than listing the devices directory. |
| `host-error` | Any other unexpected HTTP status. |
| `read-only-token` | The repository answered, but `permissions.push` is `false`. |
| `conflict` | The write's `sha` was stale and the one retry also failed (R4). |
| `unexpected` | Anything else, for example a blob that does not match its `sha`. |
| plus `repo-has-data` | As above, found during a round. |

### Status

`status()` returns `{ state, code }` (and a message the app may replace). The state is the coarse group; the code is
the exact case. Choose the **first row that applies**, in this order; the order matters, because several conditions
can hold at once.

| # | Condition | State | Code |
| --- | --- | --- | --- |
| 1 | The device has no connection settings. | `not-set-up` | `not-set-up` |
| 2 | It has settings but no token. | `needs-token` | `needs-token` |
| 3 | The last round failed. | `offline` for `network`, else `error` | the round error code |
| 4 | This device's own file is `newer`. | `needs-app-update` | `own-file-newer` |
| 5 | Own file `damaged`. | `own-file-unreadable` | `own-file-damaged` |
| 6 | Own file `malformed`. | `own-file-unreadable` | `own-file-malformed` |
| 7 | Own file `wrong-key`, some other file is `wrong-key`, and no other file reads. | `own-file-unreadable` | `key-mismatch` |
| 8 | Own file `wrong-key`, and another device's file reads. | `own-file-unreadable` | `own-file-old-key` |
| 9 | Own file `wrong-key`, otherwise. | `own-file-unreadable` | `own-file-unchecked` |
| 10 | Another device's file is `newer`. | `needs-app-update` | `newer-file` |
| 11 | Another file is `wrong-key` and this device has no readable file of its own. | `error` | `this-device-key` |
| 12 | Another file is `wrong-key`, this device's file reads, and another device's file reads too. | `error` | `other-device-key` |
| 13 | Another file is `wrong-key`, this device's file reads, and no other device's file reads. | `error` | `keys-differ` |
| 14 | Another file is `damaged`. | `error` | `damaged-file` |
| 15 | Another file is `malformed`. | `error` | `malformed-file` |
| 16 | A device's counter went back (R12). | `rollback` | `rollback` |
| 17 | A round is running, or none has succeeded yet. | `syncing` | `syncing` |
| 18 | Otherwise. | `ok` | `ok` |

`newer` in rows 4 and 10 also covers a state the app declined as coming from a newer version of the app (§5).
Rows 5 to 9 also say whether the user may choose to replace this device's file (`canReplace`): true for 5, 6, 8
and 9, false for 7 (R3). Row 4 never allows it. Rows 11 to 15 carry the names of up to 3 files, sorted. `ok` means
this device's last round worked, not that every device agrees.
