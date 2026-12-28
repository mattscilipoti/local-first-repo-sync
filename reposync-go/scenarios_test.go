package reposync

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/mattscilipoti/local-first-repo-sync/reposync-go/reposynctest"
)

// The Go runner for test-scenarios/rounds-v2.json (see that folder's README for the contract). It uses the fake of
// GitHub in reposynctest, as test/scenarios.test.mjs uses the JavaScript fake. It does not import the JavaScript
// or its fake: the point is a second implementation that agrees.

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

// ── The runner ──────────────────────────────────────────────────────────────

func loadSpec(t *testing.T) scenarioSpec {
	t.Helper()
	raw, err := os.ReadFile("../test-scenarios/rounds-v2.json")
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
func snapshotOthers(h *reposynctest.FakeGitHub, project, own string) string {
	var parts []string
	for _, dir := range h.Dirs() {
		for _, name := range h.Names(dir) {
			if dir == project+"/devices" && name == own {
				continue
			}
			b, _ := h.File(dir, name)
			parts = append(parts, dir+"/"+name+":"+hex.EncodeToString(b))
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, "\n")
}

// fileOf is the bytes of one file in the fake, or nil.
func fileOf(h *reposynctest.FakeGitHub, dir, name string) []byte {
	b, _ := h.File(dir, name)
	return b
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
	host := reposynctest.New(spec.Repo)
	host.ReadOnly = sc.Repo.Push != nil && !*sc.Repo.Push
	for _, f := range sc.Repo.Files {
		dir, name, b := sealFile(t, spec, f)
		host.Put(dir, name, b)
	}
	if sc.Repo.NoCommits {
		host.ClearCommits()
	}

	app := NewToySet(sc.Device.Items...)
	own := spec.Devices["A"]
	d := NewDevice(spec.AppID, own, app, host.Client())
	clock := &fakeClock{now: time.Unix(1_800_000_000, 0)} // moved by `wait` steps
	d.Clock = clock
	ownName := own + ".bin"
	ownDir := spec.Project + "/devices"
	// device.items is state the device already holds, not an edit it has to announce: no MarkChanged here.
	// The IV is fixed by neither the scenario nor the app: it stays random here, as R14 requires.

	others := snapshotOthers(host, spec.Project, ownName)
	for i, st := range sc.Steps {
		where := fmt.Sprintf("step %d (%s)", i+1, st.Op)
		host.ClearRequests()
		ownBytes, _ := host.File(ownDir, ownName)
		before := append([]byte(nil), ownBytes...)
		result := "ok"

		switch st.Op {
		case "connect":
			if sc.Device.Secret != nil {
				link := "#repo=" + spec.Repo + "&project=" + spec.Project + "&secret=" + spec.Secrets[*sc.Device.Secret]
				if joined, _ := d.JoinFromLink(link, false); !joined {
					t.Fatalf("%s: the link was refused", where)
				}
			}
			if err := d.Connect(spec.Repo, reposynctest.Token); err != nil {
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
				host.Put(dir, name, b)
			}
			if st.FailPut != nil {
				host.FailPut.Status, host.FailPut.Times = st.FailPut.Status, st.FailPut.Times
			}
			if st.FailGet != nil {
				host.FailGet.Status, host.FailGet.Times = st.FailGet.Status, st.FailGet.Times
			}
			if st.OnListing != nil {
				host.OnListingNth = st.OnListing.Nth
				file := st.OnListing.PutFile
				host.OnListing = func() {
					dir, name, b := sealFile(t, spec, file)
					host.Put(dir, name, b)
					others = snapshotOthers(host, spec.Project, ownName) // the host did this, not the device
				}
			}
			if st.Offline != nil {
				host.Offline = *st.Offline
			}
			if st.RateLimited != nil {
				host.RateLimited = *st.RateLimited
			}
			if st.TokenRejected != nil {
				host.Token = reposynctest.Token
				if *st.TokenRejected {
					host.Token = "rejected"
				}
			}
			others = snapshotOthers(host, spec.Project, ownName)
		default:
			t.Fatalf("unknown op %s", st.Op)
		}

		// Every step: nothing is deleted, and no file but this device's own changed (R1).
		puts, blobGets, outside := 0, 0, 0
		for _, c := range host.Requests() {
			if c.Method == "DELETE" {
				t.Errorf("%s: a delete was sent", where)
			}
			if c.Method == "PUT" {
				puts++
			}
			if c.Method == "GET" && strings.Contains(c.Path, "/git/blobs/") {
				blobGets++
			}
			if strings.Contains(c.Path, "/other-app/") {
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
		if ex.Requests != nil && len(host.Requests()) != *ex.Requests {
			t.Errorf("%s: %d requests, want %d", where, len(host.Requests()), *ex.Requests)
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

func checkOwnFile(t *testing.T, where string, spec scenarioSpec, d *Device, host *reposynctest.FakeGitHub, dir, name string, before []byte, want json.RawMessage) {
	t.Helper()
	stored, exists := host.File(dir, name)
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
