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

- **`RepoSync`** (`src/repo-sync.js`): connects a Yjs document to a repository. It pulls, merges, encrypts and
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
sync.onChange(() => showStatus(sync.status())); // { state, code, message }

// First device: the user chooses "start sync". This creates the key.
await sync.connect({ repo: "me/my-app-data", token });
const link = sync.syncLink(location.href); // open this on the other devices; it carries the key, not the token

// Another device: open the link, then enter that device's own token.
sync.joinFromLink(location.href);
await sync.connect({ repo: "me/my-app-data", token });

// Every later visit: resume.
sync.start();
```

Each device needs a fine-grained GitHub token for that one repository, with **Contents: Read and write**. Use a
private repository. The secret in the link is the key: anyone with the link and read access to the repository
can decrypt. Save a recovery record (`buildRecoveryRecord`) somewhere outside the browser.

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
npm run lint:workflows   # actionlint on .github/workflows (installed by the devcontainer)
npm run test:github      # against real GitHub: needs REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN for a
                         # private repository kept for testing; REPO_SYNC_TEST_EMPTY_REPO, optional, adds a
                         # one-time check of a repository with no commits (see test/real-github.test.mjs).
                         # Also runs the Go reference against GitHub (test/real-github-go.test.mjs)
npm run clean:test-repo  # lists files an interrupted real-GitHub run left under integration/; add `-- --yes` to remove
```

The devcontainer has everything installed. CI runs the tests on Node 22, 24 and 26 and the Python check.
Rules for contributors, people and AI alike, are in [`AGENTS.md`](AGENTS.md).

## License

[MIT](LICENSE) © Matt Scilipoti
