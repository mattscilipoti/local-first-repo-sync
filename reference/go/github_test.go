package reposync

import (
	"net/http"
	"strconv"
	"testing"
	"time"
)

// A rate limit, in each shape GitHub uses (docs.github.com, "Rate limits for the REST API"), and how long to wait.
func TestErrorForRateLimits(t *testing.T) {
	soon := strconv.FormatInt(time.Now().Add(300*time.Second).Unix(), 10)
	cases := []struct {
		name    string
		status  int
		headers map[string]string
		code    string
		atLeast time.Duration // RetryAfter must be in [atLeast, atMost]
		atMost  time.Duration
	}{
		{"primary: 403 with Remaining 0 and a reset time", 403, map[string]string{"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": soon}, "rate-limited", 290 * time.Second, 300 * time.Second},
		{"primary: 403 with Remaining 0 and no time", 403, map[string]string{"X-RateLimit-Remaining": "0"}, "rate-limited", 0, 0},
		{"secondary: 403 with Retry-After", 403, map[string]string{"Retry-After": "30"}, "rate-limited", 30 * time.Second, 30 * time.Second},
		{"429 alone", 429, nil, "rate-limited", 0, 0},
		{"Retry-After wins over the reset time", 429, map[string]string{"Retry-After": "120", "X-RateLimit-Reset": soon}, "rate-limited", 120 * time.Second, 120 * time.Second},
		{"403 with neither is a missing permission", 403, nil, "forbidden", 0, 0},
		{"403 with Remaining above 0 is a missing permission", 403, map[string]string{"X-RateLimit-Remaining": "4000"}, "forbidden", 0, 0},
	}
	for _, c := range cases {
		h := http.Header{}
		for k, v := range c.headers {
			h.Set(k, v)
		}
		e := errorFor(&http.Response{StatusCode: c.status, Header: h}, "list")
		if e.Code != c.code {
			t.Errorf("%s: code %q, want %q", c.name, e.Code, c.code)
		}
		if e.RetryAfter < c.atLeast || e.RetryAfter > c.atMost {
			t.Errorf("%s: RetryAfter %v, want between %v and %v", c.name, e.RetryAfter, c.atLeast, c.atMost)
		}
	}
}
