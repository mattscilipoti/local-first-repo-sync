package reposync

import (
	"net/http"
	"strconv"
	"testing"
	"time"
)

// A rate limit, in each shape GitHub uses (docs.github.com, "Rate limits for the REST API"), and how long to wait.
func TestErrorForRateLimits(t *testing.T) {
	now := time.Unix(1_800_000_000, 0) // a fixed time: nothing here depends on the real clock
	soon := strconv.FormatInt(now.Add(300*time.Second).Unix(), 10)
	cases := []struct {
		name    string
		status  int
		headers map[string]string
		code    string
		wait    time.Duration
		stated  bool
	}{
		{"primary: 403 with Remaining 0 and a reset time", 403, map[string]string{"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": soon}, "rate-limited", 300 * time.Second, true},
		{"primary: 403 with Remaining 0 and no time", 403, map[string]string{"X-RateLimit-Remaining": "0"}, "rate-limited", 0, false},
		{"secondary: 403 with Retry-After", 403, map[string]string{"Retry-After": "30"}, "rate-limited", 30 * time.Second, true},
		{"Retry-After: 0 is a stated wait of nothing", 429, map[string]string{"Retry-After": "0"}, "rate-limited", 0, true},
		{"429 alone", 429, nil, "rate-limited", 0, false},
		{"Retry-After wins over the reset time", 429, map[string]string{"Retry-After": "120", "X-RateLimit-Reset": soon}, "rate-limited", 120 * time.Second, true},
		{"403 with neither is a missing permission", 403, nil, "forbidden", 0, false},
		{"403 with Remaining above 0 is a missing permission", 403, map[string]string{"X-RateLimit-Remaining": "4000"}, "forbidden", 0, false},
	}
	for _, c := range cases {
		h := http.Header{}
		for k, v := range c.headers {
			h.Set(k, v)
		}
		e := errorFor(&http.Response{StatusCode: c.status, Header: h}, "list", now)
		if e.Code != c.code {
			t.Errorf("%s: code %q, want %q", c.name, e.Code, c.code)
		}
		if e.RetryAfter != c.wait || e.RetryAfterStated != c.stated {
			t.Errorf("%s: RetryAfter %v (stated %v), want %v (stated %v)", c.name, e.RetryAfter, e.RetryAfterStated, c.wait, c.stated)
		}
	}
}
