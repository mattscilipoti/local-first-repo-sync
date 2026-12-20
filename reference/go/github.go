package reposync

import (
	"bytes"
	"crypto/sha1" // #nosec: git's blob id is SHA-1 by definition (SPEC.md §6); it is a name, not a security check
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Error carries a stable code (SPEC.md §12) so an app can show its own words. Kind is "api", "network" or "input".
type Error struct {
	Code   string
	Kind   string
	Status int
	Detail string
	// RetryAfter, for "rate-limited": how long the host said to wait (see RetryAfterStated). The Device waits by
	// itself (Sync sends nothing meanwhile); an app that calls the Transport directly should do the same.
	RetryAfter time.Duration
	// RetryAfterStated is false when the host gave no time, which is not the same as a time of zero.
	RetryAfterStated bool
}

func (e *Error) Error() string { return e.Code + ": " + e.Detail }

// RemoteFile is one entry of a directory listing.
type RemoteFile struct {
	Name string
	SHA  string
}

// Transport is the GitHub calls of SPEC.md §6. Another host would be another Transport with its own checks.
type Transport struct {
	BaseURL string // "https://api.github.com"; tests point it elsewhere through Client
	Repo    string
	Token   string
	Client  *http.Client
	// Clock is only for turning a reset time (an absolute time) into a wait. Nil means the real time.
	Clock Clock
}

func (t *Transport) now() time.Time {
	if t.Clock == nil {
		return time.Now()
	}
	return t.Clock.Now()
}

func (t *Transport) request(method, path, etag string, body any) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, t.BaseURL+path, reader)
	if err != nil {
		return nil, &Error{Code: "unexpected", Detail: err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+t.Token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := t.Client.Do(req)
	if err != nil {
		// A network failure is "offline", not an error to alarm on (§6, Errors).
		return nil, &Error{Code: "network", Kind: "network", Detail: err.Error()}
	}
	return resp, nil
}

// isRateLimit: both of GitHub's rate limits answer 403 or 429, the primary one with Remaining 0 (and a reset time), the
// secondary one with Retry-After. A 429 is only ever a rate limit; a 403 with neither header is a missing permission.
// The JavaScript transport has the same rule in isRateLimit (src/transports/github.js).
func isRateLimit(resp *http.Response) bool {
	if resp.StatusCode == 429 {
		return true
	}
	return resp.StatusCode == 403 && (resp.Header.Get("X-RateLimit-Remaining") == "0" || resp.Header.Get("Retry-After") != "")
}

func errorFor(resp *http.Response, action string, now time.Time) *Error {
	code := "host-error"
	switch {
	case resp.StatusCode == 401:
		code = "token-rejected"
	case isRateLimit(resp):
		code = "rate-limited"
	case resp.StatusCode == 403:
		code = "forbidden"
	case resp.StatusCode == 404:
		code = "not-found"
	}
	e := &Error{Code: code, Status: resp.StatusCode, Detail: fmt.Sprintf("HTTP %d while trying to %s", resp.StatusCode, action)}
	if code == "rate-limited" {
		e.RetryAfter, e.RetryAfterStated = retryAfter(resp.Header, now)
	}
	return e
}

// retryAfter is how long GitHub said to wait, as of now: Retry-After first (seconds, or an HTTP date), else the
// primary limit's X-RateLimit-Reset (epoch seconds). The bool is false when neither is there.
func retryAfter(h http.Header, now time.Time) (time.Duration, bool) {
	if v := strings.TrimSpace(h.Get("Retry-After")); v != "" {
		if seconds, err := strconv.ParseInt(v, 10, 64); err == nil && seconds >= 0 {
			return time.Duration(seconds) * time.Second, true
		}
		if when, err := http.ParseTime(v); err == nil {
			return max(0, when.Sub(now)), true
		}
	}
	if v := h.Get("X-RateLimit-Reset"); v != "" {
		if epoch, err := strconv.ParseInt(v, 10, 64); err == nil {
			return max(0, time.Unix(epoch, 0).Sub(now)), true
		}
	}
	return 0, false
}

// Verify checks the repository and token, and refuses a token that cannot write. It reports whether the
// repository is private, so the caller can warn about a public one.
func (t *Transport) Verify() (private bool, err error) {
	resp, err := t.request("GET", "/repos/"+t.Repo, "", nil)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return false, errorFor(resp, "check the repository", t.now())
	}
	var info struct {
		Private     *bool `json:"private"`
		Permissions *struct {
			Push bool `json:"push"`
		} `json:"permissions"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return false, &Error{Code: "unexpected", Detail: err.Error()}
	}
	if info.Permissions != nil && !info.Permissions.Push {
		return false, &Error{Code: "read-only-token"}
	}
	return info.Private == nil || *info.Private, nil
}

// List returns the files in a directory. unchanged is true when etag still matches (304): nothing is downloaded.
// A 404 means nothing is published yet, whether the folder is missing or the repository has no commits at all.
func (t *Transport) List(dir, etag string) (files []RemoteFile, newETag string, unchanged bool, err error) {
	resp, err := t.request("GET", "/repos/"+t.Repo+"/contents/"+dir, etag, nil)
	if err != nil {
		return nil, "", false, err
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == 304:
		return nil, "", true, nil
	case resp.StatusCode == 404:
		return nil, "", false, nil
	case resp.StatusCode < 200 || resp.StatusCode > 299:
		return nil, "", false, errorFor(resp, "list the synced files", t.now())
	}
	var entries []struct {
		Name string `json:"name"`
		Type string `json:"type"`
		SHA  string `json:"sha"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&entries); err != nil {
		return nil, "", false, &Error{Code: "unexpected", Detail: err.Error()}
	}
	for _, e := range entries {
		if e.Type == "file" {
			files = append(files, RemoteFile{Name: e.Name, SHA: e.SHA})
		}
	}
	return files, resp.Header.Get("ETag"), false, nil
}

// gitBlobSHA is git's object id for a blob: SHA-1 of "blob <size>\0" followed by the bytes.
func gitBlobSHA(b []byte) string {
	h := sha1.New() // #nosec G401: see the import
	fmt.Fprintf(h, "blob %d\x00", len(b))
	h.Write(b)
	return fmt.Sprintf("%x", h.Sum(nil))
}

// decodeContent undoes GitHub's wrapping: standard base64 with a newline every 60 characters (§6, Download).
// Whitespace is removed first so the code does not depend on how the decoder treats it.
func decodeContent(content string) ([]byte, error) {
	stripped := strings.Map(func(r rune) rune {
		if r == ' ' || r == '\n' || r == '\r' || r == '\t' {
			return -1
		}
		return r
	}, content)
	return base64.StdEncoding.Strict().DecodeString(stripped)
}

// Read downloads a file by its blob sha, never through the contents API, which changes bytes (§6, Download).
// The bytes are checked against the sha, so a host that changes them again shows as an error, not as a
// file that looks damaged or written under another key.
func (t *Transport) Read(file RemoteFile) ([]byte, error) {
	resp, err := t.request("GET", "/repos/"+t.Repo+"/git/blobs/"+file.SHA, "", nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, errorFor(resp, "download a synced file", t.now())
	}
	var blob struct {
		Encoding string `json:"encoding"`
		Content  string `json:"content"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&blob); err != nil {
		return nil, &Error{Code: "unexpected", Detail: err.Error()}
	}
	if blob.Encoding != "base64" {
		return nil, &Error{Code: "unexpected", Detail: "blob encoding " + blob.Encoding}
	}
	raw, err := decodeContent(blob.Content)
	if err != nil {
		return nil, &Error{Code: "unexpected", Detail: err.Error()}
	}
	if gitBlobSHA(raw) != file.SHA {
		return nil, &Error{Code: "unexpected", Detail: file.Name + " did not match its sha"}
	}
	return raw, nil
}

// Write creates the file (no sha) or replaces it (its current sha) and returns the new sha. A stale or missing
// sha is a "conflict": the caller merges what is there and retries once (R4).
func (t *Transport) Write(dir, name string, content []byte, sha, message string) (string, error) {
	body := map[string]string{"message": message, "content": base64.StdEncoding.EncodeToString(content)}
	if sha != "" {
		body["sha"] = sha
	}
	resp, err := t.request("PUT", "/repos/"+t.Repo+"/contents/"+dir+"/"+name, "", body)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode <= 299 {
		var out struct {
			Content struct {
				SHA string `json:"sha"`
			} `json:"content"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			return "", &Error{Code: "unexpected", Detail: err.Error()}
		}
		return out.Content.SHA, nil
	}
	if resp.StatusCode == 409 || resp.StatusCode == 422 {
		return "", &Error{Code: "conflict", Status: resp.StatusCode}
	}
	return "", errorFor(resp, "save your data", t.now())
}
