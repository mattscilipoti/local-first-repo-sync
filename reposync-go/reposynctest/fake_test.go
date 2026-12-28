package reposynctest_test

import (
	"reflect"
	"testing"

	reposync "github.com/mattscilipoti/local-first-repo-sync/reposync-go"
	"github.com/mattscilipoti/local-first-repo-sync/reposync-go/reposynctest"
)

// What an app's own test of its sync looks like: two devices in one process, joined by the link, through the fake.
// It also shows the fake keeps to SPEC.md §6 well enough for the real rounds to run (list, download by sha, write).
func TestTwoDevicesConvergeThroughTheFake(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	appA, appB := reposync.NewToySet("a1"), reposync.NewToySet()
	a := reposync.NewDevice("test-app", "aaaaaaaaaaaaaaaa", appA, host.Client())
	b := reposync.NewDevice("test-app", "bbbbbbbbbbbbbbbb", appB, host.Client())

	if err := a.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	a.MarkChanged()
	a.Sync()

	if joined, _ := b.JoinFromLink(a.SyncLink("https://example.org/app"), false); !joined {
		t.Fatal("device B could not join from A's link")
	}
	if err := b.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	appB.Add("b1")
	b.MarkChanged()
	b.Sync()
	a.Sync()

	if want := []string{"a1", "b1"}; !reflect.DeepEqual(appA.Items(), want) || !reflect.DeepEqual(appB.Items(), want) {
		t.Errorf("A has %v, B has %v, want both %v", appA.Items(), appB.Items(), want)
	}
	if got := host.Names("test-app/devices"); len(got) != 2 {
		t.Errorf("files %v, want one per device", got)
	}
}

func TestTheFakeFailsTheWaysItIsToldTo(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	app := reposync.NewToySet("x")
	d := reposync.NewDevice("test-app", "aaaaaaaaaaaaaaaa", app, host.Client())
	host.Offline = true
	if err := d.Connect("me/sync-data", reposynctest.Token); err == nil {
		t.Fatal("connected while offline")
	}
	host.Offline = false
	host.RateLimited = true
	if err := d.Connect("me/sync-data", reposynctest.Token); err == nil {
		t.Fatal("connected while rate limited")
	}
}
