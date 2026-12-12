# Rules for AI assistants working on local-first-repo-sync

These apply to every AI model and tool in this repo. Read [README.md](README.md), then [SPEC.md](SPEC.md).

- **The spec and the vectors are the authority.** [SPEC.md](SPEC.md) and `test-vectors/` define the wire format.
  Code in `reference/` only proves the spec can be implemented; if it disagrees with the vectors, the code is wrong.
- **A vector change is a format change.** Regenerating `test-vectors/*.json` must produce no diff unless the format
  itself changed on purpose. If it did, that needs a new format version and the owner's approval, because every app
  that implements it (JavaScript, Go, Kotlin) has to change too. Never edit a vector by hand.
- **Two implementations must agree.** `node --test` and `python3 test/verify_vectors.py` both pass before any
  change to the spec, the reference code or the vectors is considered done. Python is deliberately independent of the
  JavaScript; do not make it import the reference code.
- **Secrets stay out.** Never put a real secret, token or recovery record in a file, a test, a log or a commit. The
  vectors use a fixed, public, made-up secret. Keep real tokens out of AI conversations.
- **Not independently security-reviewed.** Say so when describing the project. Do not claim the format is safe for
  sensitive data, and mark unverified behaviour as unverified.
- **Hosts and apps stay separate from the format.** The format is host-independent; each host's API goes in its own
  transport section. An app's data model, UI and merge rules do not belong here, except as requirements on the
  merge (SPEC.md §1).
- **Consumers are other projects.** Their code (for example triplog in deliverd) lives in their repos. Do not edit
  them from here; describe what they need to change.
- **Design background** is in `docs/local-first-sync-handoff.md` in the Squirrel Tracks repository (data-model
  lessons, security model, recovery plan, and §17, the review that overrides §15-§16 where they differ). The copy
  in devcontainer-kit is an older snapshot; do not use it. The notes describe Squirrel Tracks, the first
  implementation; where they and SPEC.md disagree on the wire format, SPEC.md wins.
- **Ask before anything outward-facing:** pushing, publishing to npm, creating or renaming the GitHub repository,
  changing its settings. The GitHub repository and the package are both `local-first-repo-sync`; this local folder
  is still named `local-first-github-sync`.
- **Scheduled checks cost no AI usage.** Use Dependabot and plain scripts, not scheduled AI runs.
- **Explain why in comments**, for the owner. Name functions and scripts for what they do.
- **Rules for AI are for every model:** write them here, not in a tool-specific file, unless the owner names a tool.
