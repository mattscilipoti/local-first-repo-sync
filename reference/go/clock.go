package reposync

import "time"

// Clock is where the device gets the time, so a test (or an app with its own notion of time) can move it. The
// device uses it only for the wait after a rate limit (SPEC.md §6, Errors). Nothing in the format depends on it.
type Clock interface {
	Now() time.Time
}

// SystemClock is the real time, the default for a new Device.
type SystemClock struct{}

// Now returns the current time.
func (SystemClock) Now() time.Time { return time.Now() }
