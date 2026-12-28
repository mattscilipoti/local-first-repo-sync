# Brief: triplog moves to reposync-go v0.3.0

Written for: the AI session (and the owner) working on `triplog` in the `deliverd` repository. It follows
[triplog.md](triplog.md) and [the v0.2.0 brief](triplog-update-v0.2.0.md). This repository keeps a copy as the record
of what was handed over.

**Start only once the tag `reposync-go/v0.3.0` exists** on `main`.

This fixes the three library gaps from triplog's code review, so its workarounds can go. The wire format and vectors
did not change. The package is still experimental and **not independently security-reviewed**.

## What to do

1. **Pin the tag** `reposync-go/v0.3.0`.
2. **Remove triplog's own `flock` on `<storage file>.lock` first.** `OpenFileStorage` now locks that same file, so
   keeping both makes every open fail with `ErrStorageInUse`.
   - Call `Close` when a command is done with the storage.
   - Commands that write (`sync stop`, `join`) now fail with `ErrStorageInUse` while the app is open: say "close the
     app first".
   - Commands that only look (`sync status`) use `OpenFileStorageReadOnly`.
3. **Replace the `PUT` watcher** with `Device.HasUnpublishedChanges()` and `Device.LastPush()`. The mark is now saved
   with the connection and survives a restart and `Connect`. An edit still needs `MarkChanged`.
   - A device upgraded from v0.2.0 has no saved mark. Call `MarkChanged` once after the upgrade, or keep triplog's
     own mark until it has published.
4. **Change `JoinFromLink`.** It is now `JoinFromLink(link string, replaceConnection bool) (joined bool, err error)`.
   Pass `false`. On `link-replaces-connection`, ask the user, then pass `true`. Remove the throwaway-`NewDevice`
   comparison. A user with a mistyped link (`this-device-key`) also needs this confirmation to open the right one.
5. **Use `reposynctest`** in place of triplog's own GitHub test double.

## Done means

- triplog pins the tag, has no lock or `PUT` watcher of its own, and its Go tests pass.
- A link for another key asks before it replaces anything, on the phone and in the TUI.
- Say what was not tried: real GitHub, a real phone, two processes.
