# local-first-repo-sync

Serverless sync for local-first apps: every device is an equal replica, merged through a git repository you
own, end-to-end encrypted.

> **Status: experimental.** The code works and is tested, but it is not published to npm, it has one app moving
> onto it, and the API may change before 1.0.
> **It has not been independently security-reviewed. Do not rely on it for sensitive data yet.**

## The idea

- Each device keeps the **full data locally** (a CRDT such as [Yjs](https://yjs.dev)), so the app works offline
  with no account and no backend of its own.
- To sync, each device publishes **one encrypted file holding its whole state** into a **private git repository
  you own**, and merges the other devices' files. A device only ever writes its own file, so devices never
  overwrite each other, and they do not need to be online at the same time.
- Files are encrypted on the device (AES-256-GCM) with a key derived from a secret that travels only in a link
  you share between your own devices. The host sees ciphertext, plus file names, sizes and commit times.
- Access tokens are per device, limited to the one repository, and never leave the device.

## What it is not

- **Not direct device-to-device networking.** Devices share a store; they do not connect to each other.
- **Not multi-user collaboration.** It is for one person's devices.
- **Not a promise that the host learns nothing.** Contents are encrypted; metadata is not hidden.

## What is here

- **`RepoSync`** (`src/repo-sync.js`): connects an app's state, a Yjs document or your own, to a repository. It pulls, merges, encrypts and
  pushes, schedules rounds in the background, and reports a `status()` with stable codes an app can show in its
  own words.
- **`GitHubTransport`** (`src/transports/github.js`): the GitHub calls. Other hosts are assumed to be similar,
  but each needs its own transport and checks; `test/transport-contract.test.mjs` is the list it must pass.
- **Recovery** (`src/recovery.js`): a recovery record the user keeps (for example in a password manager), a
  check that it was saved, a reminder, and backup files.
- **A command-line tool** (`local-first-repo-sync list | delete | recover`): see which device files exist and
  whether they are readable, delete stale ones, and rebuild the data from the repository, as of any date.
- **A fake GitHub** (`local-first-repo-sync/testing`): an in-memory stand-in at the `fetch` level, for an app's
  own tests.

## Using it

Not on npm yet; depend on the repository. ESM only, Node 22.12 or later (or any current browser), with
[Yjs](https://yjs.dev) 13.6+ as a peer dependency.

```sh
npm install github:mattscilipoti/local-first-repo-sync yjs
```

```js
import * as Y from "yjs";
import { RepoSync, browserHooks } from "local-first-repo-sync";

const doc = new Y.Doc(); // the app's data
const sync = new RepoSync({ ...browserHooks(), appId: "my-app", Y, doc, storage: localStorage });
sync.onChange(() => showStatus(sync.status())); // { state, code, message }; a rate limit adds retryAt (a Date)

// First device: the user chooses "start sync". This creates the key.
await sync.connect({ repo: "me/my-app-data", token });
const link = sync.syncLink(location.href); // open this on the other devices; it carries the key, not the token

// Another device: open the link, then enter that device's own token.
sync.joinFromLink(location.href); // throws "link-replaces-connection" on a device that syncs under another key
await sync.connect({ repo: "me/my-app-data", token });

// Every later visit: resume.
sync.start();
```

Each device needs a fine-grained GitHub token for that one repository, with **Contents: Read and write**. Use a
private repository. The secret in the link is the key: anyone with the link and read access to the repository
can decrypt. Save a recovery record (`buildRecoveryRecord`) somewhere outside the browser.

A link for a different repository, project or key never replaces a connection by itself: catch
`link-replaces-connection`, ask the user, then call `joinFromLink(link, { replaceConnection: true })`. The status
`this-device-key` (a mistyped link) is one case where the user will want to.

`sync.hasUnpublishedChanges` says whether this device has written its changes, whatever `status()` says about other
devices' files. It is saved, so it survives a reload. Changes are noticed only between `start()` and `stop()`.

### Advice for apps

Found while the first Go app was being built; none of these is something the library can do for you.

- **Status during a round:** keep a copy the screen can read, so it never waits for the lock a round holds.
- **Storage location:** name the storage after the database it belongs to, or test and real data can share one
  connection.
- **New token:** offer a way to enter it. `connect` with the same repository keeps the key.
- **Uninstall:** on a phone it deletes the key. Warn first, and require a recovery record or a second synced device.
- **Secrets in logs:** filter tokens, `secret=` in links, `"secret":` and `local-first-recovery/` in a record's JSON,
  and the `Secret:` line of its text form.
- **Forms:** keep what was typed when the user switches away to copy a link or token.
- **Merged changes:** keep the selection by id across a reload, or the next key can hit another row.

### An app that does not use Yjs

Give `state` instead of `Y` and `doc`: three functions, which may be asynchronous (IndexedDB is).

```js
const sync = new RepoSync({
  ...browserHooks(), appId: "my-app", storage: localStorage,
  state: {
    encode: async () => Uint8Array,            // this device's whole state, deleted records included
    merge: async (bytes) => {},                // merge another device's state into this one
    subscribe: (onLocalChange) => unsubscribe, // call onLocalChange after each of the app's own edits
  },
});
```

The merge must be idempotent, commutative and associative (SPEC.md §1): for example rows keyed by id, the later
stamp wins, and a deleted row stays as a tombstone. Three rules for the functions:

- **`subscribe` is called for the app's own edits, never after a merge** (R8). A merge that announced itself would
  be published back, and devices would write at each other for ever.
- **`merge` throws `StateFromNewerAppError` for a state from a newer version of the app**, having written nothing.
  The file is then handled like one from a newer format version: reported as `needs-app-update` (`newer-file`, or
  `own-file-newer` for this device's own file), skipped, never overwritten if it is the device's own, and it holds
  back neither the other files nor this device's own writes. Any other error from `merge` fails the round
  (`unexpected`), is tried again next round, and until it stops **no later file in that round is merged and this
  device does not publish**.
- **`encode` resolves to a `Uint8Array`.** Anything else is reported and nothing is written.

`Y` and `doc` are the shorthand for `state: yjsState({ Y, doc })`, which is exported.

### Changing your state's schema

Start your state with your own schema identifier (SPEC.md §5) and change it in **two releases**:

1. A release that *reads* the new schema and still *writes* the old one.
2. Once the devices that matter run release 1, a release that writes the new one.

Devices are never all updated at once (a phone can be offline for weeks), so a device left on the old version meets
files it cannot read. `StateFromNewerAppError` is the backup for that device: it keeps working with what it can
read and shows "update the app". It is not a way to skip the two releases, because that device is out of sync
until it is updated. Adding fields that a reader ignores needs no new schema identifier.

## Where the design lives

- [`SPEC.md`](SPEC.md) and [`test-vectors/`](test-vectors/): the wire format and protocol, the authority for
  any implementation in any language. [`reference/format.mjs`](reference/format.mjs) is a dependency-free
  reference for the file format.
- [`docs/design-notes.md`](docs/design-notes.md): data-model rules, the security model, decisions, the recovery
  plan, and what was learned on the way (for example §20, a GitHub API that changed file bytes).
- [`docs/extraction-plan.md`](docs/extraction-plan.md): how the code came here from
  [Squirrel Tracks](https://github.com/mattscilipoti/squirrel-tracks), which will be its first user.

## Developing

```sh
npm test                 # node --test, then the vectors checked independently in Python
npm run vectors          # regenerate test-vectors/; must change nothing unless the format changed
npm run timings          # regenerate src/timings.js and reposync-go/timings.go from shared/timings.json (the one source of waits and intervals)
npm run lint:workflows   # actionlint on .github/workflows (installed by the devcontainer)
npm run test:github      # against real GitHub: needs REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN for a
                         # private repository kept for testing; REPO_SYNC_TEST_EMPTY_REPO, optional, adds a
                         # one-time check of a repository with no commits (see test/real-github.test.mjs).
                         # Also runs the Go package against GitHub (test/real-github-go.test.mjs).
                         # Starts with scripts/preflight-github.mjs: lists the resources it will use and fails
                         # early if one is missing or the token cannot write; it writes nothing.
npm run clean:test-repo  # lists files an interrupted real-GitHub run left under integration/; add `-- --yes` to remove
```

The devcontainer has everything installed. CI runs the tests on Node 22, 24 and 26 and the Python check.
Rules for contributors, people and AI alike, are in [`AGENTS.md`](AGENTS.md).

## License

[MIT](LICENSE) © Matt Scilipoti
