// Command interop is one run of a Go device, driven by test/interop.test.mjs so that the JavaScript package and
// this Go reference can be checked against the same repository (the fake GitHub, served over HTTP).
//
// It reads one JSON request on standard input and writes one JSON answer on standard output. The secret and
// token travel on standard input, never in arguments (AGENTS.md: arguments show in process lists). They are
// the made-up ones of the tests.
//
// The state is opaque here: this device does not understand the other app's state, it only carries bytes. The
// test hands it a state to publish and reads back every state this device merged. That is enough to prove the
// format, the key, the host calls and the counters agree across the two languages, without a shared data model.
package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"

	reposync "github.com/mattscilipoti/local-first-repo-sync/reposync-go"
)

// bytesApp publishes the bytes it was given and remembers every state it was asked to merge.
type bytesApp struct {
	state    []byte
	received [][]byte
}

func (a *bytesApp) Encode() ([]byte, error) { return a.state, nil }

func (a *bytesApp) Merge(state []byte) error {
	a.received = append(a.received, append([]byte(nil), state...))
	return nil
}

type request struct {
	BaseURL  string `json:"baseUrl"`
	Repo     string `json:"repo"`
	Token    string `json:"token"`
	AppID    string `json:"appId"`
	Project  string `json:"project"`
	DeviceID string `json:"deviceId"`
	// Secret is the secret to take from a link; empty means "start sync": make one (R6).
	Secret string `json:"secret"`
	// StateHex is this device's state. It is published by the first round if the device has no file yet.
	StateHex string `json:"stateHex"`
	// Edited says the app changed its state since its last run, so a returning device must publish it again.
	Edited bool `json:"edited"`
	// Record is a recovery record (JSON text) to restore from instead of a link.
	Record string `json:"record"`
	// CheckRecord, when set, only parses that record for a device of AppID and answers with the result's code:
	// nothing is connected and no host is called.
	CheckRecord string `json:"checkRecord"`
	// StorageFile, when set, makes the device remember in that file (OpenDevice): its id, connection and counters.
	// DeviceID is then ignored, and a run that finds a stored connection syncs with it instead of connecting.
	StorageFile string `json:"storageFile"`
	// Rounds is how many extra rounds to run after connecting.
	Rounds int `json:"rounds"`
}

type answer struct {
	Result      string   `json:"result"`
	Status      status   `json:"status"`
	ReceivedHex []string `json:"receivedHex"`
	Secret      string   `json:"secret"`
	DeviceID    string   `json:"deviceId"`
	// Link and Record are what this device would give another device or the user (SPEC.md §7, §8).
	Link   string `json:"link"`
	Record string `json:"record"`
}

type status struct {
	State string   `json:"state"`
	Code  string   `json:"code"`
	Names []string `json:"names"`
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "interop:", err)
	os.Exit(1)
}

func main() {
	var req request
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fail(err)
	}
	state, err := hex.DecodeString(req.StateHex)
	if err != nil {
		fail(err)
	}
	app := &bytesApp{state: state}
	client := &http.Client{Timeout: 10 * time.Second}
	d := reposync.NewDevice(req.AppID, req.DeviceID, app, client)
	if req.StorageFile != "" {
		storage, err := reposync.OpenFileStorage(req.StorageFile)
		if err != nil {
			fail(err)
		}
		if d, err = reposync.OpenDevice(req.AppID, app, client, storage); err != nil {
			fail(err)
		}
	}
	// Empty means the real api.github.com, the Device's default; tests against the fake give their own address.
	if req.BaseURL != "" {
		d.BaseURL = req.BaseURL
	}
	if req.CheckRecord != "" {
		out := answer{Result: "ok"}
		if err := d.JoinFromRecord([]byte(req.CheckRecord), false); err != nil {
			out.Result = errorCode(err)
		}
		write(out)
		return
	}
	if req.Record != "" {
		if err := d.JoinFromRecord([]byte(req.Record), false); err != nil {
			fail(err)
		}
	}
	if req.Secret != "" {
		link := "#repo=" + req.Repo + "&secret=" + req.Secret
		if req.Project != "" {
			link += "&project=" + req.Project
		}
		if joined, err := d.JoinFromLink(link, false); err != nil {
			fail(err)
		} else if !joined {
			fail(fmt.Errorf("the link is not valid"))
		}
	}
	out := answer{Result: "ok"}
	if req.Token == "" && d.Settings() != nil {
		d.Sync() // a restart: the stored connection and token are used as they are
	} else if err := d.Connect(req.Repo, req.Token); err != nil {
		out.Result = errorCode(err)
		fmt.Fprintln(os.Stderr, "interop: connect:", err)
	}
	out.DeviceID = d.DeviceID
	// Connect forgets earlier changes (it starts afresh), so the app's change is announced after it, as a
	// real app's edits come after it has connected.
	if req.Edited && out.Result == "ok" {
		d.MarkChanged()
		d.Sync()
	}
	for i := 0; i < req.Rounds; i++ {
		d.Sync()
	}
	s := d.Status()
	out.Status = status{State: s.State, Code: s.Code, Names: s.Names}
	if s.Detail != "" {
		fmt.Fprintln(os.Stderr, "interop: status detail:", s.Detail)
	}
	for _, r := range app.received {
		out.ReceivedHex = append(out.ReceivedHex, hex.EncodeToString(r))
	}
	if st := d.Settings(); st != nil {
		out.Secret = st.Secret
		out.Link = d.SyncLink("https://example.org/app")
		out.Record = string(d.BuildRecoveryRecord("https://example.org/app", time.Now()).JSON())
	}
	write(out)
}

func errorCode(err error) string {
	if e, ok := err.(*reposync.Error); ok {
		return e.Code
	}
	return "error"
}

func write(out answer) {
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fail(err)
	}
}
