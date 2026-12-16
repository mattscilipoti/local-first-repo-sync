# Brief: move Squirrel Tracks to local-first-repo-sync 068482a

Written for: the AI session (and the owner) working in the Squirrel Tracks repository. This repository keeps a copy
as the record of what was handed over.

This follows [the brief for 6d0d4cc](squirrel-tracks-6d0d4cc.md). If that one is not done yet, do it first, or
together with this one: `068482a` contains everything in `6d0d4cc`. The hand test of `6d0d4cc` sent back two notes,
and both are fixed here. The rules from the first brief still hold:
- Do not edit the package from Squirrel Tracks.
- Ask before anything outward-facing.
- Keep tokens, secrets and recovery records out of files, logs and the conversation.
- The package is not independently security-reviewed.

## 1. Bump the pin

```sh
npm install github:mattscilipoti/local-first-repo-sync#068482a
```

Then rebuild the vendored bundle (`npm run vendor`) and commit it with the lockfile.

## 2. A device with a doubtful key no longer publishes (new rule R13)

**What changed.** A device that got its secret from a link or recovery record does not write its first file if
all three hold:
- it has no file of its own yet;
- it has read no other device's file;
- at least one other file fails its key check.

It keeps syncing, so it keeps reading. `status()` returns state `error`, code `this-device-key`, whose message
says this device's key probably differs and advises opening the sync link from a device that already syncs, or
restoring from a recovery record. Once another device's file reads, it publishes on that round. Nothing typed
in the meantime is lost: it is in the local document and goes into that first file. The rule is in SPEC.md §6
(R13) and the acceptance list (§9 item 12).

A device that created its own secret is not affected: R7 already covers it, with code `repo-has-data`.

**What Squirrel Tracks changes:**
- Nothing is required in the code: `this-device-key` was already a status the app shows.
- Check that the screen for `this-device-key` offers both routes the message names: open a sync link, and
  restore from a recovery record. Restoring needs `{ replaceConnection: true }` here, because the device is
  connected (see the 6d0d4cc brief, section 2).
- Remove any workaround or advice written for the old behaviour, for example telling the owner to delete the
  wrong-key device's file with the CLI after a mistyped link. A file written before this fix stays until it is
  deleted: the CLI's `delete --unreadable` still removes it.
- Tests: rerun the hand test from the notes (two devices syncing, a third joins with one character of the secret
  changed). The repository must still hold two files, the third device shows `this-device-key`, and after opening
  the right link it publishes and the others read it.

## 3. `other-device-key` is split, and `keys-differ` is new

**What changed.** When this device's own file reads but another device's file fails the key check:
- if another device's file also reads, the status is `other-device-key` (as before). This device's key agrees
  with at least one other device, so the odd one out is very likely the one at fault;
- if no other device's file reads, the status is the new **`keys-differ`** (state `error`, with `names` like
  `other-device-key`). With two devices the right one and the wrong one see exactly this, so the message names no
  culprit: "this device and that one use different keys, and one of them has the wrong one. If you just opened a
  sync link on this device, check that link. Otherwise, on the other device, open the sync link from a device
  that already syncs."

**What Squirrel Tracks changes:**
- Handle `keys-differ` wherever the app handles `other-device-key`, such as a switch on the code, a mapping to
  its own text or an icon. Check what the app does with a code it does not know. If it falls back to
  `status().message`, the package's text shows until this is done.
- If the app passes its own text through the `messages` option, add one for `keys-differ`. Keep it neutral about
  which device is wrong.
- Do not offer "restore from a recovery record" for `keys-differ` by default. The device may be the healthy one,
  which is the reason the app gave for not offering it on `other-device-key`.
- Tests: a device that reads only its own file and sees one wrong-key file shows `keys-differ`; with a third
  device sharing its key, it shows `other-device-key`.

## Done means

- The pin is `068482a`, and the vendored bundle and lockfile match it.
- The 6d0d4cc brief is done.
- The mistyped-link hand test leaves no new file, shows `this-device-key`, and recovers with the right link.
- `keys-differ` is handled like `other-device-key`, with neutral text, and tests cover both codes.
- Advice written for the old behaviour is gone.
- All the app's tests pass.
- Anything else the package lacks is written down for the owner, not patched in Squirrel Tracks.
