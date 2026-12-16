# Brief: move Squirrel Tracks to local-first-repo-sync 6d0d4cc

Written for: the AI session (and the owner) working in the Squirrel Tracks repository, after the swap to
local-first-repo-sync. This repository keeps a copy as the record of what was handed over.

The swap reported four gaps in the package. The owner decided on all four, and three are fixed in commit
`6d0d4cc`. This brief says what changed and what Squirrel Tracks should change to match. The rules from the
first brief still hold:
- Do not edit the package from Squirrel Tracks.
- Ask before anything outward-facing.
- Keep tokens, secrets and recovery records out of files, logs and the conversation.
- The package is not independently security-reviewed.

## 1. Bump the pin

```sh
npm install github:mattscilipoti/local-first-repo-sync#6d0d4cc
```

Then rebuild the vendored bundle (`npm run vendor`) and commit it with the lockfile. Later commits in the package
that change only `docs/` need no bump.

## 2. Restoring a recovery record on a device that is already set up

**What changed.** `joinFromRecord(record)` now refuses when the device is already set up with a different
repository, project or key. It throws a `RepoSyncError` with code `record-replaces-connection` (`kind: "input"`),
and the device keeps its connection and keeps syncing. Called as `joinFromRecord(record, { replaceConnection: true })`,
it switches to the record and restarts sync with the token it already has, if that token is for the same
repository. Restoring on a device with no connection, or one already using that record, works as before.

**Why.** A record is for a device that has lost its connection. On a device that is syncing, restoring is usually
a mistake (an old record, the wrong button). The deliberate case is a device whose key is wrong: statuses
`key-mismatch` and `this-device-key` advise restoring from a recovery record.

**What Squirrel Tracks changes:**
- Remove the app's own guard against restoring while connected. The package does this now.
- Where the restore action catches errors, handle `record-replaces-connection`. Show its message (or the app's
  own text, through the `messages` option) and offer to replace the connection, asking the user first. If they
  confirm, call again with `{ replaceConnection: true }`.
- On the screens for `key-mismatch` and `this-device-key`, the restore action may pass `{ replaceConnection: true }`
  straight away, after the usual confirmation, because the user is there to fix a wrong key.
- Tests: restoring over a different connection is refused and leaves the connection alone. Confirmed, it
  switches. Use `local-first-repo-sync/testing` as the existing sync tests do.

## 3. The CLI no longer deletes format v1 files

**What changed.** With `REPO_SYNC_LINK` and `--app squirrel-tracks`, the CLI lists a file with version byte 1 as
"format v1, from the old app". `delete --unreadable` leaves those files alone. A v1 file is deleted only when it
is named and `--force` is given, after the usual typed confirmation.

**What Squirrel Tracks changes:** remove the README warning that `delete --unreadable` deletes v1 files, or replace
it with one line: "the old v1 files are kept until you delete them by name with `--force`". Keep the advice to keep
those files, and the old `ettGithubSync` settings, until the owner decides to delete them.

## 4. Rollback counters are kept for every repository and project

**What changed.** The `squirrel-tracks:highest-counters` entry used to hold counters for one (repository, project).
Moving to another and back forgot them, so a rollback in the first one could go unreported. It now keeps one set
per (repository, project): `{ datasets: [{ repo, project, highest }] }`. The older one-set entry is still read,
and is rewritten in the new shape at the next counter change.

**What Squirrel Tracks changes:** nothing, unless its own code or tests read that storage entry directly. Search
for `highest-counters`. Anything found should stop reading it: the entry belongs to the package.

## 5. Not planned: a reader for format v1 files

The owner decided not to build one, because only the owner has v1 data. The route to old data is the export taken
before the switch, and the old app version. Do not build one in Squirrel Tracks either. If someone else turns out
to have v1 data, raise it with the owner.

## Done means

- The pin is `6d0d4cc`, and the vendored bundle and lockfile match it.
- The app's own restore guard is gone, `record-replaces-connection` is handled, and the wrong-key screens can
  replace the connection after confirming. Tests cover both paths.
- The README warning about v1 files is removed or corrected.
- Nothing in the app reads `squirrel-tracks:highest-counters`.
- All the app's tests pass. A browser check confirms a refused restore and a confirmed replace.
- Anything else the package lacks is written down for the owner, not patched in Squirrel Tracks.
