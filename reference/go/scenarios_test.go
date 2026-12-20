package reposync

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"
)

// The Go runner for test-scenarios/rounds-v2.json (see that folder's README for the contract). It owns a small
// fake of GitHub, as test/scenarios.test.mjs does with the JavaScript fake. It does not import the JavaScript
// or its fake: the point is a second implementation that agrees.

const fakeToken = "github_pat_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

type scenarioFile struct {
	Device  string   `json:"device"`
	Secret  string   `json:"secret"`
	Counter uint64   `json:"counter"`
	Items   []string `json:"items"`
	Tamper  string   `json:"tamper"`
	Dir     string   `json:"dir"`
}

type expectStatus struct {
	State      string   `json:"state"`
	Code       string   `json:"code"`
	Names      []string `json:"names"`
	CanReplace *bool    `json:"canReplace"`
}

type expectation struct {
	Result                 *string         `json:"result"`
	HasSecret              *bool           `json:"hasSecret"`
	Puts                   *int            `json:"puts"`
	BlobGets               *int            `json:"blobGets"`
	Requests               *int            `json:"requests"`
	RequestsOutsideProject *int            `json:"requestsOutsideProject"`
	Items                  *[]string       `json:"items"`
	OwnFile                json.RawMessage `json:"ownFile"`
	Status                 *expectStatus   `json:"status"`
}

type step struct {
	Op            string                       `json:"op"`
	Add           []string                     `json:"add"`
	Seconds       int                          `json:"seconds"`
	PutFile       *scenarioFile                `json:"putFile"`
	FailPut       *struct{ Status, Times int } `json:"failPut"`
	FailGet       *struct{ Status, Times int } `json:"failGet"`
	Offline       *bool                        `json:"offline"`
	TokenRejected *bool                        `json:"tokenRejected"`
	RateLimited   *bool                        `json:"rateLimited"`
	OnListing     *struct {
		Nth     int          `json:"nth"`
		PutFile scenarioFile `json:"putFile"`
	} `json:"onListing"`
	Expect *expectation `json:"expect"`
}

type scenario struct {
	Name   string   `json:"name"`
	Covers []string `json:"covers"`
	Repo   struct {
		Files     []scenarioFile `json:"files"`
		NoCommits bool           `json:"noCommits"`
		Push      *bool          `json:"push"`
	} `json:"repo"`
	Device struct {
		Secret *string  `json:"secret"`
		Items  []string `json:"items"`
	} `json:"device"`
	Steps []step `json:"steps"`
}

type scenarioSpec struct {
	AppID     string            `json:"appId"`
	Project   string            `json:"project"`
	Repo      string            `json:"repo"`
	Secrets   map[string]string `json:"secrets"`
	Devices   map[string]string `json:"devices"`
	Scenarios []scenario        `json:"scenarios"`
}

// ── The fake host ───────────────────────────────────────────────────────────

type request struct{ method, path string }

// fakeHost is GitHub as far as SPEC.md §6 uses it. It is an http.RoundTripper, so the device's real HTTP code
// runs, and it can fail the way a network does (offline) as a handler cannot.
type fakeHost struct {
	repo                 string
	noCommits, readOnly  bool
	dirs                 map[string]map[string][]byte // devices dir -> file name -> bytes
	version              int
	committed            bool
	offline, rateLimited bool
	token                string
	failPut              struct{ status, times int }
	failGet              struct{ status, times int } // answers the next blob downloads with status
	onListing            func()
	onListingNth         int // run onListing after this many listings of a devices directory
	listings             int
	calls                []request
}

func newFakeHost(repo string) *fakeHost {
	return &fakeHost{repo: repo, dirs: map[string]map[string][]byte{}, token: fakeToken}
}

func (h *fakeHost) put(dir, name string, b []byte) {
	if h.dirs[dir] == nil {
		h.dirs[dir] = map[string][]byte{}
	}
	h.dirs[dir][name] = b
	h.version++
	h.committed = true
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

func (h *fakeHost) RoundTrip(r *http.Request) (*http.Response, error) {
	if h.offline {
		return nil, errors.New("network down")
	}
	h.calls = append(h.calls, request{r.Method, r.URL.Path})
	rec := httptest.NewRecorder()
	h.serve(rec, r)
	return rec.Result(), nil
}

func (h *fakeHost) serve(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if r.Header.Get("Authorization") != "Bearer "+h.token {
		jsonResponse(w, 401, map[string]string{})
		return
	}
	if h.rateLimited {
		w.Header().Set("X-RateLimit-Remaining", "0")
		jsonResponse(w, 403, map[string]string{})
		return
	}
	root := "/repos/" + h.repo
	if path == root {
		jsonResponse(w, 200, map[string]any{"private": true, "permissions": map[string]bool{"push": !h.readOnly}})
		return
	}
	if blob := regexp.MustCompile("^" + regexp.QuoteMeta(root) + "/git/blobs/([0-9a-f]{40})$").FindStringSubmatch(path); blob != nil && r.Method == "GET" {
		if h.failGet.times > 0 {
			h.failGet.times--
			jsonResponse(w, h.failGet.status, map[string]string{"message": "server error"})
			return
		}
		for _, files := range h.dirs {
			for _, b := range files {
				if gitBlobSHA(b) == blob[1] {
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
			if h.onListing != nil && h.listings == h.onListingNth {
				h.onListing()
				h.onListing = nil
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
			list = append(list, map[string]any{"name": n, "type": "file", "sha": gitBlobSHA(files[n]), "size": len(files[n])})
		}
		w.Header().Set("ETag", etag)
		jsonResponse(w, 200, list)
		return
	}
	at := strings.LastIndex(rest, "/")
	dir, name := rest[:at], rest[at+1:]
	switch r.Method {
	case "PUT":
		if h.failPut.times > 0 {
			h.failPut.times--
			jsonResponse(w, h.failPut.status, map[string]string{"message": "stale"})
			return
		}
		var body struct{ Content, SHA string }
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		current, exists := h.dirs[dir][name]
		if exists && body.SHA != gitBlobSHA(current) {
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
		h.put(dir, name, b)
		status := 201
		if exists {
			status = 200
		}
		jsonResponse(w, status, map[string]any{"content": map[string]string{"sha": gitBlobSHA(b)}})
	case "DELETE":
		jsonResponse(w, 200, map[string]any{}) // never expected: the runner fails the scenario if one arrives
	default:
		jsonResponse(w, 404, map[string]string{})
	}
}

// ── The runner ──────────────────────────────────────────────────────────────

func loadSpec(t *testing.T) scenarioSpec {
	t.Helper()
	raw, err := os.ReadFile("../../test-scenarios/rounds-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var s scenarioSpec
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	return s
}

// sealFile makes a scenario's file with this package's own format code, under a fixed IV.
func sealFile(t *testing.T, spec scenarioSpec, f scenarioFile) (dir, name string, b []byte) {
	t.Helper()
	dir = f.Dir
	if dir == "" {
		dir = spec.Project + "/devices"
	}
	project := strings.TrimSuffix(dir, "/devices")
	appID := spec.AppID
	if f.Dir != "" {
		appID = project // another app's directory: that app's name is both appId and project
	}
	deviceID := spec.Devices[f.Device]
	items := append([]string{}, f.Items...)
	sort.Strings(items)
	state, _ := json.Marshal(items)
	b, err := Seal(spec.Secrets[f.Secret], Context{AppID: appID, Project: project, DeviceID: deviceID}, f.Counter, state, bytes.Repeat([]byte{byte(f.Counter)}, ivBytes))
	if err != nil {
		t.Fatal(err)
	}
	switch f.Tamper {
	case "flip-ciphertext-bit":
		b[20] ^= 1
	case "version-1":
		b[0] = 1
	case "version-3":
		b[0] = 3
	}
	return dir, deviceID + ".bin", b
}

// snapshotOthers is every file but this device's own, so a change to anyone else's file shows (R1).
func snapshotOthers(h *fakeHost, project, own string) string {
	var parts []string
	for dir, files := range h.dirs {
		for name, b := range files {
			if dir == project+"/devices" && name == own {
				continue
			}
			parts = append(parts, dir+"/"+name+":"+hex.EncodeToString(b))
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "\n")
}

// fakeClock is the device's time in a scenario: it stands still until a `wait` step moves it.
type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

func TestScenarios(t *testing.T) {
	spec := loadSpec(t)
	if len(spec.Scenarios) == 0 {
		t.Fatal("no scenarios found")
	}
	for _, sc := range spec.Scenarios {
		t.Run(sc.Name, func(t *testing.T) { runScenario(t, spec, sc) })
	}
}

func runScenario(t *testing.T, spec scenarioSpec, sc scenario) {
	host := newFakeHost(spec.Repo)
	host.noCommits = sc.Repo.NoCommits
	host.readOnly = sc.Repo.Push != nil && !*sc.Repo.Push
	for _, f := range sc.Repo.Files {
		dir, name, b := sealFile(t, spec, f)
		host.put(dir, name, b)
	}
	if sc.Repo.NoCommits {
		host.committed = false
	}

	app := NewToySet(sc.Device.Items...)
	own := spec.Devices["A"]
	d := NewDevice(spec.AppID, own, app, &http.Client{Transport: host})
	clock := &fakeClock{now: time.Unix(1_800_000_000, 0)} // moved by `wait` steps
	d.Clock = clock
	ownName := own + ".bin"
	ownDir := spec.Project + "/devices"
	if len(sc.Device.Items) > 0 {
		d.MarkChanged()
	}
	// The IV is fixed by neither the scenario nor the app: it stays random here, as R14 requires.

	others := snapshotOthers(host, spec.Project, ownName)
	for i, st := range sc.Steps {
		where := fmt.Sprintf("step %d (%s)", i+1, st.Op)
		host.calls = nil
		host.listings = 0
		before := append([]byte(nil), host.dirs[ownDir][ownName]...)
		result := "ok"

		switch st.Op {
		case "connect":
			if sc.Device.Secret != nil {
				link := "#repo=" + spec.Repo + "&project=" + spec.Project + "&secret=" + spec.Secrets[*sc.Device.Secret]
				if !d.JoinFromLink(link) {
					t.Fatalf("%s: the link was refused", where)
				}
			}
			if err := d.Connect(spec.Repo, fakeToken); err != nil {
				var e *Error
				if errors.As(err, &e) {
					result = e.Code
				} else {
					result = "threw " + err.Error()
				}
			}
		case "round":
			d.Sync()
		case "edit":
			for _, item := range st.Add {
				app.Add(item)
			}
			d.MarkChanged()
		case "wait":
			clock.now = clock.now.Add(time.Duration(st.Seconds) * time.Second)
		case "replace-own-file":
			d.ReplaceOwnFile()
		case "host":
			if st.PutFile != nil {
				dir, name, b := sealFile(t, spec, *st.PutFile)
				host.put(dir, name, b)
			}
			if st.FailPut != nil {
				host.failPut.status, host.failPut.times = st.FailPut.Status, st.FailPut.Times
			}
			if st.FailGet != nil {
				host.failGet.status, host.failGet.times = st.FailGet.Status, st.FailGet.Times
			}
			if st.OnListing != nil {
				host.onListingNth = st.OnListing.Nth
				file := st.OnListing.PutFile
				host.onListing = func() {
					dir, name, b := sealFile(t, spec, file)
					host.put(dir, name, b)
					others = snapshotOthers(host, spec.Project, ownName) // the host did this, not the device
				}
			}
			if st.Offline != nil {
				host.offline = *st.Offline
			}
			if st.RateLimited != nil {
				host.rateLimited = *st.RateLimited
			}
			if st.TokenRejected != nil {
				host.token = fakeToken
				if *st.TokenRejected {
					host.token = "rejected"
				}
			}
			others = snapshotOthers(host, spec.Project, ownName)
		default:
			t.Fatalf("unknown op %s", st.Op)
		}

		// Every step: nothing is deleted, and no file but this device's own changed (R1).
		puts, blobGets, outside := 0, 0, 0
		for _, c := range host.calls {
			if c.method == "DELETE" {
				t.Errorf("%s: a delete was sent", where)
			}
			if c.method == "PUT" {
				puts++
			}
			if c.method == "GET" && strings.Contains(c.path, "/git/blobs/") {
				blobGets++
			}
			if strings.Contains(c.path, "/other-app/") {
				outside++
			}
		}
		if got := snapshotOthers(host, spec.Project, ownName); got != others {
			t.Errorf("%s: a file other than this device's own changed (R1)", where)
		}

		ex := st.Expect
		if ex == nil {
			continue
		}
		if ex.Result != nil && result != *ex.Result {
			t.Errorf("%s: result %q, want %q", where, result, *ex.Result)
		}
		if ex.HasSecret != nil && (d.Settings() != nil && d.Settings().Secret != "") != *ex.HasSecret {
			t.Errorf("%s: hasSecret is not %v", where, *ex.HasSecret)
		}
		if ex.Puts != nil && puts != *ex.Puts {
			t.Errorf("%s: %d PUT requests, want %d", where, puts, *ex.Puts)
		}
		if ex.Requests != nil && len(host.calls) != *ex.Requests {
			t.Errorf("%s: %d requests, want %d", where, len(host.calls), *ex.Requests)
		}
		if ex.BlobGets != nil && blobGets != *ex.BlobGets {
			t.Errorf("%s: %d blob downloads, want %d", where, blobGets, *ex.BlobGets)
		}
		if ex.RequestsOutsideProject != nil && outside != *ex.RequestsOutsideProject {
			t.Errorf("%s: %d requests outside the project, want %d", where, outside, *ex.RequestsOutsideProject)
		}
		if ex.Items != nil && fmt.Sprint(app.Items()) != fmt.Sprint(*ex.Items) {
			t.Errorf("%s: items %v, want %v", where, app.Items(), *ex.Items)
		}
		if ex.Status != nil {
			got := d.Status()
			if got.State != ex.Status.State || got.Code != ex.Status.Code {
				t.Errorf("%s: status %s/%s, want %s/%s", where, got.State, got.Code, ex.Status.State, ex.Status.Code)
			}
			if ex.Status.Names != nil && fmt.Sprint(got.Names) != fmt.Sprint(ex.Status.Names) {
				t.Errorf("%s: names %v, want %v", where, got.Names, ex.Status.Names)
			}
			if ex.Status.CanReplace != nil && got.CanReplace != *ex.Status.CanReplace {
				t.Errorf("%s: canReplace %v, want %v", where, got.CanReplace, *ex.Status.CanReplace)
			}
		}
		if len(ex.OwnFile) > 0 {
			checkOwnFile(t, where, spec, d, host, ownDir, ownName, before, ex.OwnFile)
		}
	}
}

func checkOwnFile(t *testing.T, where string, spec scenarioSpec, d *Device, host *fakeHost, dir, name string, before []byte, want json.RawMessage) {
	t.Helper()
	stored, exists := host.dirs[dir][name]
	var keyword string
	if json.Unmarshal(want, &keyword) == nil {
		switch keyword {
		case "absent":
			if exists {
				t.Errorf("%s: own file exists, want absent", where)
			}
		case "unchanged":
			if !bytes.Equal(stored, before) {
				t.Errorf("%s: own file changed", where)
			}
		default:
			t.Fatalf("%s: unknown ownFile keyword %q", where, keyword)
		}
		return
	}
	var spec2 struct {
		Counter *uint64  `json:"counter"`
		Items   []string `json:"items"`
	}
	if err := json.Unmarshal(want, &spec2); err != nil {
		t.Fatal(err)
	}
	if !exists {
		t.Errorf("%s: own file does not exist", where)
		return
	}
	outcome, counter, state := Open(d.Settings().Secret, Context{AppID: spec.AppID, Project: spec.Project, DeviceID: spec.Devices["A"]}, stored)
	if outcome != OK {
		t.Errorf("%s: own file does not open with the device's secret: %s", where, outcome)
		return
	}
	if spec2.Counter != nil && counter != *spec2.Counter {
		t.Errorf("%s: counter %d, want %d", where, counter, *spec2.Counter)
	}
	check := NewToySet()
	if err := check.Merge(state); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(check.Items()) != fmt.Sprint(spec2.Items) {
		t.Errorf("%s: own file items %v, want %v", where, check.Items(), spec2.Items)
	}
}
