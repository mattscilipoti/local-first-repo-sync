// The error type and message lookup shared by the core and the transports. In its own module so that
// neither has to import the other.
import { DEFAULT_MESSAGES } from "./messages.js";

export class RepoSyncError extends Error {
  /** code: a stable key from messages.js; kind: "api" | "network" | "input"; status: the HTTP status, or 0. */
  constructor(code, message, { status = 0, kind = "api" } = {}) {
    super(message);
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
