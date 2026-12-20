// Generated from shared/timings.json by scripts/generate-timings.mjs (npm run timings). Do not edit by hand:
// change the JSON and regenerate. A test fails if this file and the JSON disagree.

// How often a running device pulls in the background. A poll with an unchanged ETag is a 304, which
// GitHub does not count against the primary rate limit.
export const POLL_INTERVAL_MS = 60000;

// How long after a local change before a round is scheduled, so a burst of edits makes one write, not
// many.
export const PUSH_DELAY_MS = 10000;

// The first wait after a rate limit when the host gave no time (no Retry-After, no reset time). It
// doubles for each rate limit in a row. GitHub's advice for a secondary limit without Retry-After is
// at least a minute.
export const RATE_LIMIT_UNSTATED_WAIT_MS = 60000;

// The most the doubling of the unstated wait reaches: 15 minutes. It does not limit a time the host
// gave.
export const RATE_LIMIT_UNSTATED_WAIT_CAP_MS = 900000;

// The longest any rate-limit wait can be, a host-given time included: an hour, since GitHub's primary
// limit resets hourly and a longer wait is more likely a wrong header than a real wait.
export const RATE_LIMIT_WAIT_CAP_MS = 3600000;
