// Generated from shared/timings.json by scripts/generate-timings.mjs (npm run timings). Do not edit by hand:
// change the JSON and regenerate. A test fails if this file and the JSON disagree.

package reposync

import "time"

// How often a running device pulls in the background. A poll with an unchanged ETag is a 304, which
// GitHub does not count against the primary rate limit.
const PollInterval = 60000 * time.Millisecond

// How long after a local change before a round is scheduled, so a burst of edits makes one write, not
// many.
const PushDelay = 10000 * time.Millisecond

// The first wait after a rate limit when the host gave no time (no Retry-After, no reset time). It
// doubles for each rate limit in a row. GitHub's advice for a secondary limit without Retry-After is
// at least a minute.
const RateLimitUnstatedWait = 60000 * time.Millisecond

// The most the doubling of the unstated wait reaches: 15 minutes. It does not limit a time the host
// gave.
const RateLimitUnstatedWaitCap = 900000 * time.Millisecond

// The longest any rate-limit wait can be, a host-given time included: an hour, since GitHub's primary
// limit resets hourly and a longer wait is more likely a wrong header than a real wait.
const RateLimitWaitCap = 3600000 * time.Millisecond
