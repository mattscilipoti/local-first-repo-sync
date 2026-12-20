// The error type and message lookup shared by the core and the transports. In its own module so that
// neither has to import the other.
import { DEFAULT_MESSAGES } from "./messages.js";

export class RepoSyncError extends Error {
  /**
   * code: a stable key from messages.js; kind: "api" | "network" | "input"; status: the HTTP status, or 0.
   * retryAfterMs: for "rate-limited", how long the host said to wait, or null when it did not say.
   */
  constructor(code, message, { status = 0, kind = "api", retryAfterMs = null } = {}) {
    super(message);
    this.retryAfterMs = retryAfterMs;
    this.name = "RepoSyncError";
    this.code = code;
    this.status = status;
    this.kind = kind;
  }
}

/** (code, details) => text, using the app's replacements over the defaults in messages.js. */
export function textFor(messages = {}) {
  const all = { ...DEFAULT_MESSAGES, ...messages };
  return (code, details = {}) => {
    const message = all[code] ?? code;
    return typeof message === "function" ? message(details) : message;
  };
}

/**
 * Thrown by an app's `state.merge` for a state it cannot read because it comes from a newer version of the app
 * (a schema it does not know yet). RepoSync then treats that file like one of a newer format version: it reports
 * "update the app", skips the file without merging it, never overwrites it if it is this device's own, and carries
 * on with the other files and with this device's own writes (SPEC.md §5). `merge` must have written nothing.
 *
 * Any other error from `merge` is a failure of the round, and holds back every later file until it stops
 * happening. The `code` is also checked, so a copy of the package vendored twice still recognises it.
 */
export class StateFromNewerAppError extends Error {
  constructor(message = "This state comes from a newer version of the app.") {
    super(message);
    this.name = "StateFromNewerAppError";
    this.code = "state-from-newer-app";
  }
}

export const isStateFromNewerApp = (error) => error instanceof StateFromNewerAppError || error?.code === "state-from-newer-app";
