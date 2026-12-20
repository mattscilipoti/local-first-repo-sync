# Round scenarios

`rounds-v2.json` holds scenarios for the round rules of SPEC.md (§6 Round, §9, R1-R14): what a device does, and
what it reports, when it meets a given repository. The vectors in `test-vectors/` prove an implementation can read
and write one file; these prove it behaves correctly across many files and rounds. An implementation conforms when
its own runner passes every scenario. `test/scenarios.test.mjs` is the JavaScript runner and the model for others.

The file is written by hand. It holds **no encrypted bytes**: each runner seals the repository's files with its own
implementation of SPEC.md §5, so a scenario also exercises that code. (A change here is not a format change, but
it does change what every implementation must do: ask the owner first.)

## The toy app

A device's state is a **set of strings**, merged by union. One item is special: **a state that contains `@newer` is one
this app version cannot read** (as if a newer version of the app had written it), so the app declines to merge it, writing nothing
(`StateFromNewerAppError` in JavaScript, `ErrStateFromNewerApp` in Go). A runner encodes it however its implementation likes
(the state is opaque to the format); JavaScript uses a Yjs map, Go can use sorted JSON. `edit` adds strings.

## Fields

Top level: `appId`, `project`, `repo` (the same in every scenario), `secrets` (names `S1`, `S2`, ... to 22-character
secrets), `devices` (names `A`, `B`, `C` to device ids). **`A` is always the device under test.**

A scenario has `name`, `covers` (the rules and §9 items it tests), `why`, then:

- `repo.files`: files already in the repository. A file is `{ device, secret, counter, items }`, sealed under that
  secret with the scenario's `appId` and `project`, with any fixed IV. Optional: `dir` (a devices directory of
  another app, for example `other-app/devices`, sealed with that app's name as both `appId` and `project`) and
  `tamper`: `flip-ciphertext-bit` (flip bit 0 of byte 20), `version-1` or `version-3` (set byte 0).
- `repo.noCommits`: the repository has no commits at all (the contents API answers 404, SPEC.md §6).
- `repo.push: false`: the repository's `permissions.push` is `false`.
- `device.secret`: the secret name the device holds, taken from a link (so it did **not** create it), or `null` for
  a device with no secret. `device.items`: its local state before the first step.
- `steps`, run in order.

## Steps

| `op` | What happens |
| --- | --- |
| `connect` | The user enters the repository and token. With `device.secret` set, the device first takes that secret from a link. With `null`, it makes a secret (the user chose "start sync", R6). The device then runs one round. |
| `round` | One round: list, download and merge, write if needed. |
| `edit` | `add`: strings are added to the device's local state. |
| `wait` | `seconds` pass on the device's clock. After a rate limit a device sends nothing until its wait is over (SPEC.md §6, Errors), so a scenario moves time with this step. Both runners give the device a clock that stands still until then. |
| `replace-own-file` | The user chooses to replace this device's unreadable file (R3), after which a round runs. The new file's counter is what the device remembers plus 1, or 1 (R11). |
| `host` | The host or another device acts. Any of: `putFile` (a file, as above, is written or replaced), `failPut: { status, times }` (the next `times` writes of any file are answered with `status`), `failGet: { status, times }` (the next `times` blob downloads are answered with `status`), `offline`, `tokenRejected`, `rateLimited` (true or false, until changed), `onListing: { nth, putFile }` (after the `nth` listing of the devices directory in the next step, the file appears). |

## What a runner checks

After every step, with no need to say so in the scenario:

- Nothing was deleted, and **no file but this device's own changed** (R1).

After a step that has `expect`, whatever it names:

| Key | Meaning |
| --- | --- |
| `result` | `ok`, or the error code the operation was refused with (§12, operation errors). Only `connect` and `replace-own-file`. A failure inside the round is not a result; it is the status. |
| `hasSecret` | Whether the device holds a secret afterwards. |
| `puts` | The number of write requests (`PUT`) the device sent in this step, failed ones included. |
| `requests` | The number of requests of any kind the device sent in this step. |
| `blobGets` | The number of blob downloads in this step. |
| `requestsOutsideProject` | The number of requests whose path names another app's directory. |
| `items` | The device's local state, sorted. |
| `ownFile` | `absent`; `unchanged` (the same bytes as before the step); or `{ counter?, items }`: opens with the device's own secret, with that counter (if given) and those items. |
| `status` | `{ state, code, names?, canReplace? }` as in SPEC.md §12. `names` is the sorted list of file names the code is about. |

## Listings, for `onListing`

A connect that makes a new secret lists the devices directory three times: the check before making the secret (R5),
the pull of its round, and the re-list right before its first write (R7). The scenario `a-file-appears-before-...`
relies on that count (`nth: 2`). An implementation that lists differently should say so, and the scenario should be
changed here, not worked around.

## Known gaps

- When a device's own file is unreadable it cannot read its counter (R11), so the scenarios do not say what counter
  the replacement carries. SPEC.md does not either.
- Behaviour of `connect` when a round fails (for example `token-rejected` on the first round) is covered only for a
  read-only token.
