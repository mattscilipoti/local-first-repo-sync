package reposync

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/mattscilipoti/local-first-repo-sync/reposync-go/reposynctest"
)

func connectedForTest(t *testing.T, st Storage, host *reposynctest.FakeGitHub) (*Device, *ToySet) {
	t.Helper()
	d, app := openForTest(t, st, host)
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	return d, app
}

func TestUnusableFileElsewhereDoesNotLeaveChangesUnpublished(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	d, app := connectedForTest(t, NewMemoryStorage(), host)
	host.Put("scn-app/devices", "bbbbbbbbbbbbbbbb.bin", []byte{9, 9, 9})
	before := d.LastPush()
	app.Add("x")
	d.MarkChanged()
	if !d.HasUnpublishedChanges() {
		t.Fatal("a change not yet written")
	}
	d.Sync()
	if d.Status().State == "ok" {
		t.Fatal("the other file should show in the status")
	}
	if d.HasUnpublishedChanges() || d.LastPush().Before(before) || d.LastPush().IsZero() {
		t.Errorf("written, yet unpublished=%v lastPush=%v", d.HasUnpublishedChanges(), d.LastPush())
	}
}

func TestUnpublishedChangesSurviveARestartAndANewToken(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	st := NewMemoryStorage()
	d, app := connectedForTest(t, st, host)
	app.Add("made offline")
	d.MarkChanged()

	again, _ := openForTest(t, st, host)
	if !again.HasUnpublishedChanges() {
		t.Fatal("forgotten by a restart")
	}
	if err := again.Connect("me/sync-data", reposynctest.Token); err != nil { // as when a token is replaced
		t.Fatal(err)
	}
	if again.HasUnpublishedChanges() || again.LastPush().IsZero() {
		t.Error("the first round after Connect writes the pending change")
	}
	if third, _ := openForTest(t, st, host); third.HasUnpublishedChanges() {
		t.Error("the mark stays after the write")
	}
}

func TestALinkDoesNotReplaceAConnectionUnasked(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	d, _ := connectedForTest(t, NewMemoryStorage(), host)
	before := *d.Settings()
	const otherSecret = "AAECAwQFBgcICQoLDA0ODw"
	for name, link := range map[string]string{
		"another key":        "#repo=me/sync-data&project=scn-app&secret=" + otherSecret,
		"another project":    "#repo=me/sync-data&project=elsewhere&secret=" + before.Secret,
		"another repository": "#repo=other/repo&project=scn-app&secret=" + before.Secret,
	} {
		joined, err := d.JoinFromLink(link, false)
		var e *Error
		if joined || !errors.As(err, &e) || e.Code != "link-replaces-connection" {
			t.Errorf("%s: joined=%v err=%v", name, joined, err)
		}
		if *d.Settings() != before {
			t.Fatalf("%s: the connection changed", name)
		}
	}
	if joined, err := d.JoinFromLink(d.SyncLink("x"), false); !joined || err != nil {
		t.Errorf("its own link: %v, %v", joined, err)
	}
	joined, err := d.JoinFromLink("#repo=me/sync-data&project=scn-app&secret="+otherSecret, true)
	if !joined || err != nil || d.Settings().Secret != otherSecret {
		t.Errorf("replacing on request: %v, %v", joined, err)
	}
}

func TestOneWriterPerStorageFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "store.json")
	first, err := OpenFileStorage(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Set("a", "1"); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenFileStorage(path); !errors.Is(err, ErrStorageInUse) { // still held after a save
		t.Fatalf("a second writer: %v", err)
	}
	reader, err := OpenFileStorageReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	if v, _ := reader.Get("a"); v != "1" {
		t.Errorf("read %q", v)
	}
	for _, err := range []error{reader.Set("a", "2"), reader.Remove("a")} {
		if !errors.Is(err, ErrStorageNotWritable) {
			t.Errorf("a read-only store wrote: %v", err)
		}
	}
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	if err := first.Set("a", "3"); !errors.Is(err, ErrStorageNotWritable) {
		t.Errorf("a closed store wrote: %v", err)
	}
	second, err := OpenFileStorage(path)
	if err != nil {
		t.Fatalf("after Close: %v", err)
	}
	if v, _ := second.Get("a"); v != "1" {
		t.Errorf("a = %q", v)
	}
}
