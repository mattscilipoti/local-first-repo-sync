// Default user-facing text, keyed by the code that errors and status() carry.
// Why here and not inline: the app owns its wording (its menu names, its tone, its language). It passes
// `messages` to RepoSync to replace any of these; the codes stay stable so its UI can key off them.
// A value is a string, or a function of details such as { names, status, action }.

const list = (names) => names.join(", ");

export const DEFAULT_MESSAGES = {
  // Input
  "invalid-repo": 'Enter the repository as "owner/name".',
  "invalid-project":
    "The project folder may only use letters, digits, dots, dashes, underscores and slashes.",
  "invalid-token": "That does not look like a GitHub access token.",

  // Talking to GitHub
  network: "Can't reach GitHub. Check your connection.",
  "token-rejected":
    "GitHub rejected the access token (wrong, expired or revoked). Make a new one and enter it on this device.",
  "rate-limited": "GitHub's rate limit was reached. It will recover on its own.",
  forbidden: 'The token is not allowed to do that. Give it "Contents: Read and write" on this repository.',
  "not-found": "Repository not found, or the token has no access to it.",
  "host-error": ({ status, action }) => `GitHub returned an error (${status}) while trying to ${action}.`,
  "read-only-token":
    'The token can read this repository but not write to it. Give it "Contents: Read and write".',
  conflict: "The synced file changed on GitHub while this device was saving it. It will be merged and saved again.",
  unexpected: ({ detail }) => `Something went wrong while syncing: ${detail}`,

  // Joining (SPEC.md R5-R7)
  "repo-has-data":
    "This repository already holds data from another device, which this device can't read without that device's sync link. Open the sync link from a device that already syncs, or restore from a recovery record. (Or use a new, empty repository or project.)",

  "link-replaces-connection":
    "This device already syncs with a different repository or key. Opening this link would replace that connection, and the current key may not be saved anywhere else.",

  // Recovery records (SPEC.md §8)
  "record-unsupported": "That recovery record can't be used by this app version.",
  "record-wrong-app": "That recovery record belongs to a different app.",
  "record-invalid": "The recovery record is not valid.",
  "record-replaces-connection":
    "This device already syncs with a different repository or key. Restoring this record would replace that connection. Only do so if this device's key is wrong.",

  // Status
  "needs-token": "This device has your sync link but no access token, so it is not syncing yet. Enter a token to start.",
  syncing: "Syncing with GitHub…",
  ok: "Synced with GitHub",
  "own-file-newer":
    "This device's synced file was written by a newer version of the app. Update the app (reload the page, or reinstall it) to keep syncing. Nothing was overwritten.",
  "key-mismatch":
    "This device's key does not match this repository: it can't read this device's file or any other device's. Don't replace anything yet. Open the sync link from a device that already syncs, or restore from a recovery record. Once the right key is in place, this device can republish its data.",
  "own-file-old-key":
    "This device's key is right (other devices' files read fine), but its own file in the repository was written under a different key, so nothing is being published from here. Choose to replace this device's file: this device's data is kept and republished.",
  "own-file-unchecked":
    "This device's own file in the repository was written under a different key, and no other device has published, so the key can't be checked. If you are sure this is the right key, choose to replace this device's file; otherwise open the right sync link first.",
  "own-file-damaged":
    "This device's own file in the repository is damaged, or was copied there from another device. Nothing is being published until you choose to replace it: this device's data is kept and republished.",
  "own-file-malformed":
    "This device's own file in the repository is not a sync file this version can read (it may be from an older version). Nothing is being published until you choose to replace it.",
  "newer-file": "Another device saved data with a newer version of the app. Update the app (reload the page) to read it.",
  "other-device-key": ({ names }) =>
    `Another device's data could not be read (${list(names)}): it was saved under a different key than this device's. On that device, open the sync link from this device. Only if that device is gone for good, delete its file in the repository.`,
  "keys-differ": ({ names }) =>
    `Another device's data could not be read (${list(names)}): this device and that one use different keys, and one of them has the wrong one. If you just opened a sync link on this device, check that link. Otherwise, on the other device, open the sync link from a device that already syncs. Only if that device is gone for good, delete its file in the repository.`,
  "this-device-key": ({ names }) =>
    `Data from another device could not be decrypted (${list(names)}): this device's key probably differs. Open the sync link from a device that already syncs, or restore from a recovery record. Only if that device is gone for good, delete its file in the repository.`,
  "damaged-file": ({ names }) =>
    `A synced file is damaged, or was copied under another device's name (${list(names)}). It was not read and is kept as it is.`,
  "malformed-file": ({ names }) =>
    `A file in the sync folder is not a sync file this version can read (${list(names)}). It was not read and is kept as it is.`,
  rollback: ({ names }) =>
    `A synced file went back to an older version (${list(names)}). It was put back by someone with write access to the repository, or restored from a backup. Its newer data is not lost on this device.`,
};
