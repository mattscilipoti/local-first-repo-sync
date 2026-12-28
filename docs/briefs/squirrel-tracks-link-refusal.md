# Brief: Squirrel Tracks must handle a refused sync link

Written for: the AI session (and the owner) working in the Squirrel Tracks repository. This repository keeps a copy
as the record of what was handed over.

**Not released yet:** bump the pin only once this change has a commit on `main` of local-first-repo-sync.

`joinFromLink` now **throws** (code `link-replaces-connection`) when the device is already set up with a different
repository, project or key. Before, it replaced the key at once, and the old one could be lost for good.

## What to do

1. Catch the error wherever a link is opened (usually on page load).
2. Ask the user, saying the current key may not be saved anywhere else. If they agree, call
   `joinFromLink(link, { replaceConnection: true })`.
3. Test both answers. A device with a mistyped link (`this-device-key`) takes the same path to the right link.

`hasUnpublishedChanges` now also survives a reload; no change is needed for that. Ask before anything outward-facing,
and keep tokens, secrets and recovery records out of files, logs and the conversation. The package is not
independently security-reviewed.
