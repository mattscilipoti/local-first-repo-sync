package reposync

import (
	"errors"
	"testing"

	"github.com/mattscilipoti/local-first-repo-sync/reposync-go/reposynctest"
)

// failingApp is a ToySet whose Encode can be made to fail, as an app's database read can.
type failingApp struct {
	*ToySet
	err error
}

func (a *failingApp) Encode() ([]byte, error) {
	if a.err != nil {
		return nil, a.err
	}
	return a.ToySet.Encode()
}

// App.Encode's contract: an error writes nothing, fails the round as `unexpected`, and leaves the change pending.
// Without it a failed encode would be sealed as an empty state and published for every other device to merge.
func TestAFailedEncodeWritesNothingAndIsTriedAgain(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	app := &failingApp{ToySet: NewToySet("one"), err: errors.New("database is locked")}
	d := NewDevice("scn-app", "aaaaaaaaaaaaaaaa", app, host.Client())
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		// Connect runs the first round; its failure is the thing under test, so only a different one is fatal.
		if e, ok := err.(*Error); !ok || e.Code != "unexpected" {
			t.Fatal(err)
		}
	}
	d.MarkChanged()
	d.Sync()
	if s := d.Status(); s.State != "error" || s.Code != "unexpected" {
		t.Errorf("status %+v, want error/unexpected", s)
	}
	if len(host.Names("scn-app/devices")) != 0 {
		t.Errorf("files %v: a failed encode must write nothing", host.Names("scn-app/devices"))
	}
	for _, r := range host.Requests() {
		if r.Method == "PUT" {
			t.Fatal("a write was sent after a failed encode")
		}
	}

	app.err = nil // the database opens again
	d.Sync()
	if s := d.Status(); s.State != "ok" {
		t.Fatalf("status %+v after the app recovered", s)
	}
	if got := host.Names("scn-app/devices"); len(got) != 1 {
		t.Errorf("files %v, want this device's one file: the pending change was not published", got)
	}
}
