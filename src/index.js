// The package's public entry. The names were settled with the owner on 2026-12-15 (docs/extraction-plan.md,
// step 6; the naming rule is in AGENTS.md); renaming one now breaks every app that uses it.
export { RepoSync } from "./repo-sync.js";
export { RepoSyncError, StateFromNewerAppError } from "./errors.js";
export { yjsState } from "./yjs-state.js";
export { GitHubTransport } from "./transports/github.js";
export { DEFAULT_MESSAGES } from "./messages.js";
export { browserHooks } from "./browser.js";
export * from "./recovery.js";
export * as names from "./names.js";
export * as format from "./format.js";
