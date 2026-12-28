# Brief: triplog moves to reposync-go v0.3.0

Written for: the AI session (and the owner) working on `triplog` in the `deliverd` repository. It follows
[triplog.md](triplog.md) and [the v0.2.0 brief](triplog-update-v0.2.0.md). This repository keeps a copy as the record
of what was handed over.

**`reposync-go/v0.3.0` is released** (tag on `main`, merge `1b9f7a1`). It fixes the three library gaps from triplog's
code review, so three workarounds can go. The wire format and vectors did not change. The package is still
experimental and **not independently security-reviewed**, and its exported names may change before 1.0.

The workarounds were last seen uncommitted on triplog's `triplog-sync` branch. Check what is there now before changing it.

## 1. Remove triplog's own lock first

`OpenFileStorage` now locks `<storage file>.lock`, the same file triplog locks. Keeping both makes every open fail with
`ErrStorageInUse`. Delete triplog's `flock`, then:

```go
storage, err := reposync.OpenFileStorage(path)
if errors.Is(err, reposync.ErrStorageInUse) {
    // another process has it: say "close the triplog app first"
}
defer storage.Close()
```

- **Open once per process.** A second open fails even in the same process, so an Android screen that is created again
  must reuse the open storage, or `Close` it first.
- **Commands that write** (`sync stop`, `join`, `sync now`) now fail while the app is open.
- **Commands that only look** use `reposync.OpenFileStorageReadOnly(path)`. On that device:
  - Do not call `Sync`, `Connect` or `ReplaceOwnFile`: it holds no lock and cannot save counters.
  - `Status()` cannot report the app's last round. It says `syncing`, `not-set-up` or `needs-token`. Show the
    connection (`Settings()`) and `HasUnpublishedChanges()`; do not print `syncing` as if a round were running.
  - `OpenDevice` needs a device id already stored, so it fails on a storage file that was never set up.

## 2. Replace the `PUT` watcher

Use `Device.HasUnpublishedChanges()` and `Device.LastPush()`. `Status()` answers for the whole repository, so it can
report another device's unusable file although this device's write went through.

- The mark is saved in `Storage` as `triplog:unpublished-changes` and survives a restart. `Connect` and `Disconnect`
  no longer clear it. A `Storage` of your own needs no change.
- It is set only by `MarkChanged`. A command that edits the database without the device (because the app holds the
  lock) must still be noticed: keep triplog's own way of doing that, and have the app call `MarkChanged`.
- **On upgrade, call `MarkChanged` once.** v0.2.0 saved no mark, so an edit made offline before the upgrade would
  otherwise wait for the next one. It costs one extra write.
- `LastPush()` is not saved: it is zero after a restart.

## 3. Change `JoinFromLink`

It was `JoinFromLink(link) bool`. It is now:

```go
joined, err := device.JoinFromLink(link, false)
var refused *reposync.Error
switch {
case errors.As(err, &refused) && refused.Code == "link-replaces-connection":
    // ask the user; if they agree: device.JoinFromLink(link, true)
case err != nil:
    // report it
case !joined:
    // not a valid sync link
}
```

- Remove the throwaway-`NewDevice` comparison.
- Before asking, say that the current key may not be saved anywhere else, and offer to save a recovery record.
- A user who opened a mistyped link (`this-device-key`) also has to confirm to open the right one.
- A link for another repository drops the token: the status is `needs-token` until `Connect`.
- `JoinFromRecord` has the same signature as before.
- The gomobile wrapper needs the replace choice too, as `RestoreFromRecordJSON(json, replace)` already has.

## 4. Use `reposynctest`

Replace triplog's own GitHub test double with `.../reposync-go/reposynctest`. It has been exported since v0.2.0; see
[that brief](triplog-update-v0.2.0.md), step 4.

## Steps

1. `go get github.com/mattscilipoti/local-first-repo-sync/reposync-go@v0.3.0` in each module that imports it, and
   update the version noted beside the dependency. No `replace` directive stays committed.
2. Do sections 1 to 4. Step 1 alone does not compile until section 3 is done, and without section 1 it compiles but
   cannot open its storage.
3. Run the Go and Kotlin tests, and `gomobile bind` through `phone/android/build-core.sh`.

## Tests to add

- A second open of the storage fails while the app holds it, and succeeds after `Close`.
- `sync status` works while the app is open, and writes nothing.
- A link for another key leaves `Settings()` unchanged until confirmed.
- An edit, then a restart without syncing: `HasUnpublishedChanges()` is still true.
- With another device's unusable file in the fake, a round leaves `HasUnpublishedChanges()` false.

Break each rule once and check that a test fails.

## Done means

- triplog pins v0.3.0 and has no lock, `PUT` watcher or GitHub double of its own.
- A link for another key asks before it replaces anything, on the phone and in the TUI.
- The tests above pass, and the report says what was not tried: real GitHub, a real phone, two real processes.

## Rules (unchanged)

- Do not edit this repository from deliverd. If something is missing or unclear here, describe it for the owner.
- Ask before anything outward-facing. Never put a real token, sync secret or recovery record in a file, test, log,
  commit, command-line argument or the conversation.
