// Package reposynctest is a fake of GitHub as far as SPEC.md §6 uses it, for an app's own tests of the sync: two
// devices in one process, and failures that a real host only shows by accident (offline, a rate limit, a refused
// token, a write that conflicts). It is the Go counterpart of the JavaScript package's `local-first-repo-sync/testing`.
//
// It is an http.RoundTripper, so a device's real HTTP code runs against it, and it can fail the way a network does,
// as a handler cannot. Give a device `fake.Client()`.
//
// It imports nothing from the package under test: its file format knowledge ends at "a file is some bytes", so it
// cannot agree with a bug in reposync by sharing its code. Like Device, it is not safe for use from several
// goroutines.
//
// Not independently security-reviewed; it is a test tool and checks no signatures, only a token string.
package reposynctest

import (
	"crypto/sha1" // #nosec: git's blob id is SHA-1 by definition (SPEC.md §6); it is a name, not a security check
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"sort"
	"strings"
)

// Token is a made-up fine-grained token the fake accepts by default. It is not a secret.
const Token = "github_pat_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// Request is one call a device made, as the fake saw it.
type Request struct{ Method, Path string }

// Failure answers the next Times requests of one kind with the HTTP status Status.
type Failure struct{ Status, Times int }

// FakeGitHub is one private repository with the contents and blobs calls.
type FakeGitHub struct {
	// Repo is "owner/name"; any other repository answers 404.
	Repo string
	// Token is the one token it accepts; any other answers 401. Starts as Token.
	Token string
	// ReadOnly makes the repository answer that the token cannot push.
	ReadOnly bool
	// Offline makes every request fail as a network does, before any answer.
	Offline bool
	// RateLimited answers 403 with no requests remaining, to every request.
	RateLimited bool
	// FailPut answers the next writes with a status (409 is a conflict, 500 a server error).
	FailPut Failure
	// FailGet answers the next blob downloads with a status.
	FailGet Failure
	// OnListing, when set, runs once, after the OnListingNth-th listing of a devices directory has been answered.
	// It is how another device writes in the gap between this device's listing and its write.
	OnListing    func()
	OnListingNth int

	dirs      map[string]map[string][]byte // devices dir -> file name -> bytes
	version   int
	committed bool
	listings  int
	calls     []Request
}

// New returns an empty repository, which has no commits yet (SPEC.md §6: it answers 404 to the contents API).
func New(repo string) *FakeGitHub {
	return &FakeGitHub{Repo: repo, Token: Token, dirs: map[string]map[string][]byte{}}
}

// Client is an HTTP client that talks to this fake and to nothing else.
func (h *FakeGitHub) Client() *http.Client { return &http.Client{Transport: h} }

// Put stores a file as another device (or a test) would have committed it, and makes the repository have commits.
// dir is the project's devices directory, such as "my-app/devices".
func (h *FakeGitHub) Put(dir, name string, b []byte) {
	if h.dirs[dir] == nil {
		h.dirs[dir] = map[string][]byte{}
	}
	h.dirs[dir][name] = b
	h.version++
	h.committed = true
}

// ClearCommits makes the repository answer as one with no commits again, though its files stay, until the next
// write. It is how a test says "the first write to an empty repository".
func (h *FakeGitHub) ClearCommits() { h.committed = false }

// File is the bytes stored at dir/name.
func (h *FakeGitHub) File(dir, name string) ([]byte, bool) {
	b, ok := h.dirs[dir][name]
	return b, ok
}

// Names lists the files in dir, sorted.
func (h *FakeGitHub) Names(dir string) []string {
	names := make([]string, 0, len(h.dirs[dir]))
	for n := range h.dirs[dir] {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// Dirs lists the directories that hold files, sorted.
func (h *FakeGitHub) Dirs() []string {
	dirs := make([]string, 0, len(h.dirs))
	for d := range h.dirs {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)
	return dirs
}

// Requests are the calls made since the last ClearRequests, in order. A request that failed as a network does
// (Offline) is not among them.
func (h *FakeGitHub) Requests() []Request { return h.calls }

// Listings is how many times a devices directory was listed since the last ClearRequests.
func (h *FakeGitHub) Listings() int { return h.listings }

// ClearRequests forgets the requests and the listing count, so a test can say what one round did.
func (h *FakeGitHub) ClearRequests() { h.calls, h.listings = nil, 0 }

// BlobSHA is git's object id for a blob: SHA-1 of "blob <size>\0" followed by the bytes. It is what the fake lists
// as a file's sha, and what a download is checked against (SPEC.md §6).
func BlobSHA(b []byte) string {
	h := sha1.New() // #nosec G401: see the import
	fmt.Fprintf(h, "blob %d\x00", len(b))
	h.Write(b)
	return fmt.Sprintf("%x", h.Sum(nil))
}

func jsonResponse(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// wrap60 is how GitHub sends base64: a newline after every 60 characters, the last line included.
func wrap60(b []byte) string {
	s := base64.StdEncoding.EncodeToString(b)
	var out strings.Builder
	for len(s) > 0 {
		n := min(60, len(s))
		out.WriteString(s[:n] + "\n")
		s = s[n:]
	}
	return out.String()
}

// RoundTrip makes FakeGitHub an http.RoundTripper.
func (h *FakeGitHub) RoundTrip(r *http.Request) (*http.Response, error) {
	if h.Offline {
		return nil, errors.New("network down")
	}
	h.calls = append(h.calls, Request{r.Method, r.URL.Path})
	rec := httptest.NewRecorder()
	h.serve(rec, r)
	return rec.Result(), nil
}

func (h *FakeGitHub) serve(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if r.Header.Get("Authorization") != "Bearer "+h.Token {
		jsonResponse(w, 401, map[string]string{})
		return
	}
	if h.RateLimited {
		w.Header().Set("X-RateLimit-Remaining", "0")
		jsonResponse(w, 403, map[string]string{})
		return
	}
	root := "/repos/" + h.Repo
	if path == root {
		jsonResponse(w, 200, map[string]any{"private": true, "permissions": map[string]bool{"push": !h.ReadOnly}})
		return
	}
	if blob := regexp.MustCompile("^" + regexp.QuoteMeta(root) + "/git/blobs/([0-9a-f]{40})$").FindStringSubmatch(path); blob != nil && r.Method == "GET" {
		if h.FailGet.Times > 0 {
			h.FailGet.Times--
			jsonResponse(w, h.FailGet.Status, map[string]string{"message": "server error"})
			return
		}
		for _, files := range h.dirs {
			for _, b := range files {
				if BlobSHA(b) == blob[1] {
					jsonResponse(w, 200, map[string]any{"sha": blob[1], "size": len(b), "encoding": "base64", "content": wrap60(b)})
					return
				}
			}
		}
		jsonResponse(w, 404, map[string]string{"message": "Not Found"})
		return
	}
	prefix := root + "/contents/"
	if !strings.HasPrefix(path, prefix) {
		jsonResponse(w, 404, map[string]string{})
		return
	}
	rest := strings.TrimPrefix(path, prefix)
	if (rest == "devices" || strings.HasSuffix(rest, "/devices")) && r.Method == "GET" {
		h.listings++
		defer func() {
			if h.OnListing != nil && h.listings == h.OnListingNth {
				h.OnListing()
				h.OnListing = nil
			}
		}()
		files := h.dirs[rest]
		// A repository with no commits answers 404 to the contents API, as does a missing folder (§6).
		if len(files) == 0 || !h.committed {
			jsonResponse(w, 404, map[string]string{"message": "Not Found"})
			return
		}
		etag := fmt.Sprintf(`"v%d"`, h.version)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(304)
			return
		}
		names := make([]string, 0, len(files))
		for n := range files {
			names = append(names, n)
		}
		sort.Strings(names)
		var list []map[string]any
		for _, n := range names {
			list = append(list, map[string]any{"name": n, "type": "file", "sha": BlobSHA(files[n]), "size": len(files[n])})
		}
		w.Header().Set("ETag", etag)
		jsonResponse(w, 200, list)
		return
	}
	at := strings.LastIndex(rest, "/")
	dir, name := rest[:at], rest[at+1:]
	switch r.Method {
	case "PUT":
		if h.FailPut.Times > 0 {
			h.FailPut.Times--
			jsonResponse(w, h.FailPut.Status, map[string]string{"message": "stale"})
			return
		}
		var body struct{ Content, SHA string }
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		current, exists := h.dirs[dir][name]
		if exists && body.SHA != BlobSHA(current) {
			jsonResponse(w, 409, map[string]string{"message": "sha mismatch"})
			return
		}
		if !exists && body.SHA != "" {
			jsonResponse(w, 422, map[string]string{"message": "sha not needed"})
			return
		}
		b, err := base64.StdEncoding.DecodeString(body.Content)
		if err != nil {
			jsonResponse(w, 422, map[string]string{"message": "bad content"})
			return
		}
		h.Put(dir, name, b)
		status := 201
		if exists {
			status = 200
		}
		jsonResponse(w, status, map[string]any{"content": map[string]string{"sha": BlobSHA(b)}})
	case "DELETE":
		jsonResponse(w, 200, map[string]any{}) // never expected: the runner fails the scenario if one arrives
	default:
		jsonResponse(w, 404, map[string]string{})
	}
}
