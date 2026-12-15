# local-first-repo-sync

@AGENTS.md

Run the checks with `node --test` and `python3 test/verify_vectors.py`. Regenerate vectors with
`node scripts/generate-vectors.mjs` (it must change nothing unless the format changed).
After changing `.github/workflows/`, run `npm run lint:workflows` (actionlint, from the devcontainer).
