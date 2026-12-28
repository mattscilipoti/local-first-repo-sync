# Brief: sync picr-web through a GitHub repository with local-first-repo-sync

Written for: the AI session (and the owner) working on `picr-web` in the `deliverd` repository. This repository
keeps a copy as the record of what was handed over.

picr-web keeps every route and the settings in IndexedDB on one device. Its README plans peer-to-peer sync over
WebRTC later. This brief is about a different route, already working for Squirrel Tracks: each device publishes its
whole state, encrypted, as one file in a private GitHub repository the owner controls, and merges the other
devices' files. Devices do not need to be online together, and there is no server.

Read this brief, then the package's README.md and SPEC.md (§1 on the merge, §2 on names). They are the source of
truth where this brief is unclear.

## Rules for this session

- **Do not edit the package from deliverd.** If it has a bug or lacks something, stop and describe what is
  needed; the owner changes it in the package's repository.
- Ask before anything outward-facing: pushing, creating repositories, changing GitHub settings.
- Never put a real token, sync secret or recovery record in a file, test, log, commit or the conversation.
- The package is experimental and **not independently security-reviewed**. Say so wherever picr-web describes
  syncing.

## Status: the package has the change

`RepoSync` used to sync only a Yjs document. It now also takes a `state` option, which picr-web uses instead of
`Y` and `doc`, because picr-web does not use Yjs and its state lives in IndexedDB, where reading and merging are
asynchronous:

```js
state: {
  encode: async () => Uint8Array,         // this device's whole state, tombstones included
  merge: async (bytes) => void,           // merge another device's state into this one
  subscribe: (onLocalChange) => unsubscribe, // call onLocalChange after each local edit, never after a merge
}
```

The format itself does not care what the state is: SPEC.md §1 asks only that merging is idempotent, commutative
and associative, and names "rows keyed by id with last-writer-wins by a hybrid logical clock and tombstones" as
one way. That is what picr-web's `js/db/repo.js` already does. `Y` and `doc` still work, as a ready-made `state`
(`yjsState`).

**Pin to the commit the owner names.** It is the one that merged the `state` option; the package's README
("An app that does not use Yjs") says what each function must do. If the names there differ from this brief, the
README is right and this brief is wrong.

**Changing the schema later: two releases.** Picr's devices are never all updated at once (a phone can be offline for
weeks), so a schema change goes out as **(1)** a release that *reads* the new schema and still *writes* the old
one, and only once the devices that matter run it, **(2)** a release that writes the new one. That is the path.
For the device that was missed, `merge` throws `StateFromNewerAppError` for a schema newer than it knows: the
file is then skipped and reported as "update the app", and that device keeps working with the rest. It is a
backup, not a plan: that device is out of sync until it is updated. Adding fields a reader ignores needs no new
schema identifier. (SPEC.md §5, "State from a newer version of the app".)

## Decisions for the owner before starting

These are stored or permanent, so settle them first.

- **`appId`: `picr`.** It is part of the key and cannot change without a migration (SPEC.md §2). It names the
  data, not the program: the Go picr would use the same `appId` if it ever syncs, so it can read the same files.
  The package's test vectors already use `picr` as an example.
- **Repository and project.** Either a private repository for picr alone (project `picr`, the default), or one
  shared by deliverd's apps, such as `deliverd-data`, with project `picr` beside `triplog` (SPEC.md §2). Each
  project has its own key either way.
- **The snapshot schema.** What one device's file holds, inside the encryption. Proposed:
  `{"schema":"picr-sync/1","routes":[...],"settings":{"values":{...},"stamps":{...}}}`. Here `routes` is every
  route record, deleted ones included (with `updatedAt` and `deleted: true`); leaving out tombstones brings
  deleted routes back (SPEC.md §1). Encode as UTF-8 JSON. A device that meets a schema newer than it knows must not
  merge it, and says so with `StateFromNewerAppError`; one that is not picr's schema at all throws an ordinary
  error.
- **WebRTC later, or not.** This does not stop the WebRTC plan; both can merge the same records. Decide whether
  the README's "Syncing later" section changes.

## What changes in picr-web

### 1. Fix what merging depends on

`TODO.md` lists `js/db/stores.js`: `wrap` resolves on request success, before the transaction commits. A merge
writes many records and then publishes, so fix this first, with its test, as the TODO says.

### 2. Get the package without a build step

picr-web has no build step and serves plain ES modules. The package is plain ES modules too, and its browser code
imports nothing outside itself.

- Copy the package's `src/` at the pinned commit into `picr-web/vendor/local-first-repo-sync/`, leaving out
  `src/cli/`. Do it with a small script that takes the commit, so the copy can be checked and redone; do not
  edit the copied files. Note the commit in a comment or README line beside them.
- Add every copied file to `FILES` in `sw.js` and raise `VERSION`. `test/sw.test.js` fails until the list is
  complete.
- The service worker leaves other origins alone (it returns early for them), so calls to `api.github.com`
  always go to the network. Keep it that way.

### 3. The state adapter

A new module, for example `js/db/sync.js`, connects the repository to `RepoSync`:

- **`encode`**: every route record, deleted ones included, plus the settings document with its stamps, as the
  agreed schema.
- **`merge`**:
  - Refuse a schema it does not know, without writing anything: `throw new StateFromNewerAppError()` when it is
    picr's schema at a version newer than this app reads, an ordinary `Error` for anything else.
  - Per route, by `id`: keep the record with the later `updatedAt` (stamps sort as strings in time order,
    `js/db/hlc.js`).
  - Per settings field, keep the later stamp.
  - Pass every stamp it reads to `clock.receive`, so the next local change gets a later stamp.
  - Write in one IndexedDB transaction if possible, then tell the UI to reload its state.
  - Merging the same file twice must change nothing.
- **`subscribe`**: call the listener after `saveRoute`, `removeRoute`, `importRoutes` and `saveSettings`, and
  never after a merge. A merge does not by itself need publishing.
- Make `repo.js` expose what the adapter needs (all records with their bookkeeping, a merge write, a change
  listener), keeping `loadRoutes` as it is for the UI.

Then start sync in `main.js`, after the repository is open:

```js
new RepoSync({ ...browserHooks(), appId: "picr", state, storage: localStorage })
```

### 4. The UI

Use the package's README example as the pattern.

- **Set up:** repository `owner/name` and a fine-grained token limited to that repository with
  "Contents: Read and write". Warn if the repository is public (`connect()` resolves to `{ private }`).
- **Another device:** show the sync link (`syncLink(baseUrl)`) to copy; on the other device, open it
  (`joinFromLink(location.hash)`) and enter a token. It throws `link-replaces-connection` on a device that syncs
  under another key: ask, then pass `{ replaceConnection: true }`.
- **Status:** show `status()`. Key the UI off `code`, not the English text, and replace texts through the
  `messages` option if the app's wording differs. The codes include `this-device-key`, `keys-differ`,
  `other-device-key`, `repo-has-data` and `record-replaces-connection`.
- **Recovery record:** offer to save it (`buildRecoveryRecord`, `recoveryRecordToText`) and to restore from it
  (`joinFromRecord`). On a device that is already set up, restoring needs `{ replaceConnection: true }`, after
  asking the user.
- **Export:** export stays as it is. It is the owner's backup, and the way in for data from before sync.

### 5. Tests

- **Unit tests for the adapter:**
  - a merge is idempotent and order does not matter;
  - a later stamp wins per route and per settings field;
  - a tombstone survives a merge;
  - a newer schema is refused with `StateFromNewerAppError`, and nothing is written; another unknown schema is
    refused with an ordinary error.
- **Two devices through the package's fake:** `src/testing/fake-github.js` in the vendored copy, used as the
  package's own tests use it. They converge; a route deleted on one is deleted on the other.
- **The end-to-end test** (`e2e/e2e.mjs`) gains nothing that needs GitHub. Real GitHub is checked by hand
  (below).

### 6. Before real data

1. The owner exports from picr-web.
2. Set up sync on a **throwaway private repository** with two devices (for example a browser and a phone). Edit
   on both, delete a route on one, change different settings on each, and check both end up the same.
3. Then set up the real repository, from the device that holds the data. Join the second device with the sync
   link.

## Done means

- picr-web pins and vendors the package at the commit that has the `state` option, with the service worker list
  updated.
- `stores.js` waits for the transaction to commit.
- Two devices sync through the fake in tests, and through a throwaway repository by hand.
- The UI sets up, links devices, shows status by code, and saves and restores a recovery record.
- The README says how syncing works, and that the package is not independently security-reviewed.
- Anything the package lacks is written down for the owner, not patched in deliverd.
