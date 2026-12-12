# local-first-repo-sync: wire format and protocol, version 2 (DRAFT)

**Status: draft for the owner's review. Not implemented by any app yet.** It has not been independently
security-reviewed. Where this draft chooses between options, the choice is marked **Decision** so it can be
changed before the first implementation; after that, a change needs a new format version.

This document is the contract between implementations in different languages (JavaScript in the browser, Go in
a terminal app, Kotlin on a phone). It describes only what crosses the wire: the files in the repository, how
they are encrypted, how a device finds and merges them, and what a recovery record holds. It does not describe
any app's data model, UI or scheduling. The key words MUST, SHOULD and MAY mean what RFC 2119 says. Rules are numbered **R1, R2, ...** where they are
stated, and §10 refers to them.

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
is `<project>/devices` (the *devices directory*), or `devices` when `project` is empty. Squirrel Tracks implements this
form and defaults to its own name, `squirrel-tracks`; a new app SHOULD default `project` to its `appId`.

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

## 5. File

```
byte 0        format version: 2
bytes 1..12   IV: 12 random bytes, new for every write
bytes 13..    AES-256-GCM ciphertext followed by the 16-byte tag
```

The minimum length is 29 bytes (an empty state). The **plaintext** is the app's state, opaque to the transport.
Apps SHOULD begin it with their own schema identifier and version so a reader can refuse a state it does not
understand.

Additional authenticated data:

```
aad = 0x02 || field(appId) || field(project) || field(deviceId)
```

This makes a file readable only in the context it was written for: moving it to another project or app, or
copying it under another device's name, fails authentication (negative vectors `wrong-project`, `wrong-app`,
`wrong-device`). The length prefixes keep `("ab","c")` and `("a","bc")` apart (`ambiguity` in the vectors).

**What this does not stop.** Anyone who can write the repository can still:

- delete a file, or put back an *older valid* file for the same device, because the context is identical. For a
  device that already merged the newer state, merging the old one changes nothing (the merge is idempotent and
  tombstones win), so the victims are a device joining fresh that sees only the replayed file, and anyone relying
  on a file's absence. Detecting it needs a counter (open decision 1 in §12); this version does not detect it.
- change the version byte (byte 0). It is bound in the authenticated data, but a reader branches on it before it
  can check that, so flipping 2 to 3 makes every device report "update the app" and stop writing. This is an
  availability attack only; an implementation MUST NOT claim tamper detection for byte 0.

**IV.** 96 random bits per write under one key is safe far past any realistic number of writes here (collision
risk stays negligible below about 2^32 writes under one key). A device that writes once a minute for a year is
near 5×10^5.

### Reading a file

Read the first byte, then:

| Result | When | What the reader does |
| --- | --- | --- |
| `malformed` | empty, version 0, or version 2 and shorter than 29 bytes | Report as unreadable. Do not overwrite. |
| `newer` | version above 2 | Report "update the app". Never read it as ours, **never overwrite it**. |
| `legacy` | version 1 | Read with §9, if the app has a legacy salt label; else unreadable. |
| `undecryptable` | authentication fails | Wrong secret, project, app or device, or damage. Report and keep the file. If every snapshot in the devices directory is undecryptable, report "wrong link or secret"; if only some are, report "damaged file". |
| `ok` | authentication succeeds | Hand the plaintext to the app to merge. |

A writer MUST NOT overwrite its own file when that file is `malformed`, `newer`, or `undecryptable`, except by an
explicit user choice that says what will be lost (**R3**). This is the rule that stopped the wrong-key incident in
Squirrel Tracks from destroying data.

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
- **Download**: `GET` the file with `Accept: application/vnd.github.raw+json`. Skip a file whose `sha` was already
  merged or written by this device.
- **Write own file**: `PUT /repos/{repo}/contents/{dir}/{deviceId}.bin` with JSON `{message, content (base64),
  sha}`; `sha` is the file's current sha and is omitted only when this device has no file yet. Commit message:
  `Sync from device <first 8 hex digits of deviceId>`. On `409` or `422` (the sha was stale, for example another
  tab wrote it) list and merge again, then retry once (**R4**). If the retry also fails, the device gives up until the next round and keeps its local
  state unchanged; it does not retry in a loop.
- **First join**: a device with no secret for this (repo, project) MUST NOT invent one if the devices directory (or, while a move into a project folder is possible, the old root directory) already
  holds snapshots, because it could not read them and would split the repository into two keys. It must get the
  secret from a link or recovery record (**R5**). Creating a new secret MUST be an explicit user action ("start
  sync"), never automatic (**R6**), and the device MUST list the directory again immediately before its first
  write and abort if a snapshot has appeared (**R7**). The re-list narrows the race between two fresh devices but
  cannot close it (the host does not make two creations conflict), so R6 is the real guard.
- **Round**: list, download new files and merge, then write only if local state changed since the last write or
  this device has no file yet. A device MUST NOT write on an idle poll (**R8**). Pull on start, on becoming visible and when the
  network returns; a poll of about a minute and a write delay of about ten seconds are what Squirrel Tracks uses.
- **Unusable files**: remember a file found `undecryptable`, `malformed` or `newer` by its `sha`, report it, and do
  not download it again until its `sha` changes. Otherwise every poll refetches the same bad file.
- **Moving into a project folder** (Squirrel Tracks, 2026-12-12): a device set up before project folders keeps its
  files in `devices/` at the repository root. When it connects with a project it keeps its key and records the old
  directory, then reads that directory (never writing or deleting there) so devices that have not moved are not
  lost, republishes the merged data under `<project>/devices/`, and stops looking once the old directory is gone
  (`404`). The first-join rule below counts files in **either** directory.
- **History** (optional): to read a state as of an older date or commit, list and read with the contents API's `ref`
  parameter. A transport without history cannot support "restore as of" recovery.
- **Errors**: `401` token rejected; `403` with `X-RateLimit-Remaining: 0` rate limit, otherwise missing
  permission; `404` repository missing or no access; a network failure is "offline", not an error to alarm on.

Other git hosts are assumed to be similar and are out of scope until each is checked. Behaviour on a completely
empty repository, with states above about 1 MB, under sustained rate limiting and with expiring tokens is
**unverified** (carried over from the Squirrel Tracks notes).

## 7. Link

```
<app url or scheme>#repo=<owner/repo>&project=<project>&secret=<secret>[&host=<host>]
```

`project` is omitted when empty and `host` when it is `github`. Squirrel Tracks' links today read
`#github=<owner/repo>&secret=<secret>[&project=<project>]`; a v2 reader accepts `github=` as `repo=`. A link with no
`project` means the repository root, the layout from before project folders. The link carries the key, so anyone holding it and read access to the repository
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
              "cipher": "AES-256-GCM", "ivBytes": 12, "tagBytes": 16 },
  "createdAt": "<ISO-8601>"
}
```

A reader MUST refuse a record whose `schema` or `format.version` it does not know (**R9**). The `format` fields
are descriptive only: the reader MUST derive every parameter (salt, KDF, cipher, sizes) from `format.version` alone
and never from the record's own `format.salt` or `format.kdf` (**R10**), and MAY refuse a record whose fields
contradict that version. Otherwise a tampered record could redirect key derivation. `keyGeneration` is reserved for
rotation, which this version does not define; it is always `1`. Schema `/1` records (Squirrel Tracks) stay
readable and describe format 1; their `folder` is the whole devices directory (`<project>/devices`, or `devices`), so
a reader takes the project as that path without the trailing `/devices`, and refuses any other shape. The retrieval check, reminders and backups are not
part of the wire contract; the design notes (§16-§18 of [`docs/design-notes.md`](docs/design-notes.md)) explain them.
Squirrel Tracks' working defaults, which a new app can copy:

- **Retrieval check:** after the record is saved, ask for the characters at 4 random positions of the secret (never
  the whole secret), compared locally and then discarded. It proves the saved copy can be read, not that it is safe.
- **Reminder:** ask again every 90 days until confirmed; the user can snooze for 7 days; an unreadable status counts
  as "never confirmed", so damage cannot switch reminders off. Only these dates are stored, never the secret.
- **Backups:** a plaintext export that restores without the sync secret, carrying its creation date and app version.

## 9. Legacy format 1 (read only)

Written today only by Squirrel Tracks, whose files will be converted to v2 within days; this section and its code
are then to be **deleted**, and new implementations need none of it. File: `[1][12-byte IV][AES-GCM ciphertext+tag]`, no additional data. Key:
`PBKDF2-HMAC-SHA-256(password = UTF-8 secret text, salt = UTF-8 label, 200000 iterations, 32 bytes)`, where the
label is `squirrel-tracks-github-sync-v1`. Its project is empty (files in `devices/` at the repository root) on setups from before project folders, and `squirrel-tracks` (files in `squirrel-tracks/devices/`) since 2026-12-12. Vector:
[`test-vectors/v1-legacy.json`](test-vectors/v1-legacy.json), checked against the actual Squirrel Tracks code.

**Weaker than v2.** A v1 file has no additional data, so it is not bound to a device, project or app. Anyone who
can write the repository can plant any old v1 file under any name and a client with the legacy label will decrypt
and merge it: exactly the swap attacks v2 prevents. Merge idempotence limits the damage. This is the reason the
legacy path is temporary. An empty v1 state is 29 bytes like v2 (1 + 12 + 16), so the minimum length is the same.

**Migration** (Squirrel Tracks only, since no other app has v1 files). Design notes §17 makes this a **two-phase
rollout**, so a mixed fleet cannot corrupt data:

1. Export the local data first.
2. **Phase A:** release a client that reads v1 and v2 and still **writes v1**, and get it onto every device. It also
   carries the own-file rule of §5, so it never overwrites an unreadable or newer file of its own.
3. **Phase B:** only when no device runs older code, release the client that writes v2 **at the same path**.
   An older client that still turns up sees version byte 2, reports "written by a newer version" and overwrites
   nothing.
4. Never convert by overwriting an undecryptable file.

New apps start at version 2 and carry no legacy code.

## 10. What an implementation must test (the acceptance list)

Each item names the rules it tests.

1. Every positive and negative vector.
2. Two devices never open together converge; concurrent edits merge.
3. An idle poll downloads and writes nothing; no write loops after merging a remote file (R8).
4. A stale sha (two tabs or processes of one device) recovers with one retry; a second failure ends the round
   without writing (R4).
5. Wrong secret, tampered file and swapped file are reported and never overwritten; all-files-fail and some-files-fail
   are reported differently (R3).
6. A `newer` file is reported and never overwritten (R3).
7. Two apps sharing one repository in different projects cannot read each other's files and do not touch them (R1).
8. A device with no key refuses to join a repository that already has snapshots (R5); a new secret is created only
   by explicit user action, after a re-list (R6, R7).
9. Offline, token-rejected and rate-limited states are reported distinctly and never lose local data.
10. A recovery record whose `format` contradicts its version is not used to derive anything (R9, R10).

## 11. Threat model

What each party can do. "Stop" means this format prevents it; the rest is accepted.

| Party | Can read | Can do | Not stopped |
| --- | --- | --- | --- |
| Host (GitHub) | file names, sizes, commit times, ciphertext | delete or withhold files | deletion, rollback, version-byte flip |
| Repo reader without the link | same as host | nothing to the data | learning that and when you sync |
| Repo writer without the link | same as host | delete, replay old files, flip byte 0 | all three; swapping files between names, projects or apps is stopped by the AAD (v1 files excepted, §9) |
| Link holder without the token | plaintext, if they can also read the repository | nothing to the repository | reading |
| Link holder with token | plaintext | write own-device files, delete, replay | all of it |
| Malware or XSS on a device | plaintext, secret and token (a browser app keeps both in one origin, so one XSS yields both) | everything the device can | all of it |

The secret sits in the URL fragment, so it is not sent to servers or logged by them, but it is kept in browser
history and wherever the link is pasted.

## 12. Open decisions

1. Rollback detection (§5): accept the limit, or add a per-device monotonic counter in the authenticated payload
   that each reader remembers per `deviceId` and warns on when it goes backwards (best effort: a reader that loses
   its storage forgets). This changes the format, so it must be settled before the first implementation.
2. Repository growth: every write is a new commit holding a whole-state blob, and git keeps them all. Needs a plan
   for history pruning (rewriting or recreating the repository; the contents-API `sha` is a blob sha, so the
   "already merged" skip survives a rewrite) and for compacting tombstones, which §1 keeps forever.
3. A key-check value (a short HKDF output with its own `info`) would tell "wrong secret" from "damaged file"
   exactly, instead of the §5 heuristic. Because the key already includes `appId` and `project`, it reveals only
   that two secrets are equal for the same app and project.
4. Rotation and `keyGeneration` semantics (design notes §16, stage 4, as revised by §17).
5. Whether `deviceId` should be registered somewhere so a lost device's file can be named in the app.
6. Maximum state size and what to do beyond it (needs a real-repository test).
