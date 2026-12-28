package reposync

import (
	"github.com/mattscilipoti/local-first-repo-sync/reposync-go/reposynctest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFileStorageKeepsValuesAcrossOpens(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "store.json")
	s, err := OpenFileStorage(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Get("a"); ok {
		t.Fatal("a new store holds nothing")
	}
	if err := s.Set("a", "1"); err != nil {
		t.Fatal(err)
	}
	if err := s.Set("b", "2"); err != nil {
		t.Fatal(err)
	}
	if err := s.Remove("b"); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	again, err := OpenFileStorage(path)
	if err != nil {
		t.Fatal(err)
	}
	if v, ok := again.Get("a"); !ok || v != "1" {
		t.Errorf("a = %q, %v after reopening", v, ok)
	}
	if _, ok := again.Get("b"); ok {
		t.Error("a removed key came back")
	}
	// The file holds the secret and the token: owner only, and no temporary files left over.
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0o600 {
		t.Errorf("file mode %v, want 0600", info.Mode().Perm())
	}
	dirInfo, _ := os.Stat(filepath.Dir(path))
	if dirInfo.Mode().Perm() != 0o700 {
		t.Errorf("folder mode %v, want 0700", dirInfo.Mode().Perm())
	}
	entries, _ := os.ReadDir(filepath.Dir(path))
	if len(entries) != 2 {
		t.Errorf("%d files in the folder, want only the store and its lock", len(entries))
	}
}

// A damaged file must stop the open: an empty store would let the device make a new id and secret and write over
// what it had.
func TestFileStorageRefusesADamagedFile(t *testing.T) {
	for name, content := range map[string]string{"not json": "{oops", "an array": "[]", "null": "null", "wrong value type": `{"a": 1}`} {
		path := filepath.Join(t.TempDir(), "store.json")
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenFileStorage(path); err == nil {
			t.Errorf("%s: opened", name)
		}
	}
}

func openForTest(t *testing.T, st Storage, host *reposynctest.FakeGitHub) (*Device, *ToySet) {
	t.Helper()
	app := NewToySet()
	d, err := OpenDevice("scn-app", app, host.Client(), st)
	if err != nil {
		t.Fatal(err)
	}
	return d, app
}

func TestDeviceIDIsKeptForLifeAndIsValid(t *testing.T) {
	st := NewMemoryStorage()
	first, _ := openForTest(t, st, reposynctest.New("me/sync-data"))
	if !deviceIDRe.MatchString(first.DeviceID) {
		t.Fatalf("device id %q", first.DeviceID)
	}
	second, _ := openForTest(t, st, reposynctest.New("me/sync-data"))
	if second.DeviceID != first.DeviceID {
		t.Errorf("a restart changed the device id: %s then %s", first.DeviceID, second.DeviceID)
	}
	// A damaged stored id is replaced by a good one, not trusted.
	st.Set(deviceIDKey("scn-app"), "not-an-id")
	third, _ := openForTest(t, st, reposynctest.New("me/sync-data"))
	if !deviceIDRe.MatchString(third.DeviceID) {
		t.Errorf("device id %q", third.DeviceID)
	}
}

// The whole point: a restart keeps the connection, so the device syncs again with no link and no token, replaces
// its own file, and keeps counting from where it was (R11).
func TestARestartedDeviceSyncsAgainAndKeepsCounting(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	st := NewMemoryStorage()

	d, app := openForTest(t, st, host)
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	app.Add("one")
	d.MarkChanged()
	d.Sync()
	if s := d.Status(); s.State != "ok" {
		t.Fatalf("status %+v", s)
	}
	secret := d.Settings().Secret
	own := d.ownName()
	counterOf := func() uint64 {
		_, counter, _ := Open(secret, d.ctx(), fileOf(host, "scn-app/devices", own))
		return counter
	}
	if counterOf() != 2 {
		t.Fatalf("counter %d after the start and one edit, want 2", counterOf())
	}

	// A new process: nothing but the storage and the repository.
	r, app2 := openForTest(t, st, host)
	if r.DeviceID != d.DeviceID {
		t.Fatalf("device id changed: %s -> %s", d.DeviceID, r.DeviceID)
	}
	if r.Settings() == nil || r.Settings().Secret != secret || r.Settings().Token != reposynctest.Token {
		t.Fatalf("settings not restored: %+v", r.Settings())
	}
	r.Sync()
	if s := r.Status(); s.State != "ok" {
		t.Fatalf("restarted status %+v", s)
	}
	app2.Add("two")
	r.MarkChanged()
	r.Sync()
	if got := counterOf(); got != 3 {
		t.Errorf("counter %d after a restart and an edit, want 3: it must go on, not start again", got)
	}
	if len(host.Names("scn-app/devices")) != 1 {
		t.Errorf("%d files: the restarted device must replace its own file, not add one", len(host.Names("scn-app/devices")))
	}
}

// R12 across a restart: the highest counter another device wrote is remembered, so a file put back is reported.
func TestARestartedDeviceStillNoticesAFilePutBack(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	st := NewMemoryStorage()
	d, _ := openForTest(t, st, host)
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	secret := d.Settings().Secret
	other := "bbbbbbbbbbbbbbbb"
	seal := func(counter uint64) []byte {
		b, err := Seal(secret, Context{AppID: "scn-app", Project: "scn-app", DeviceID: other}, counter, mustEncode(t, NewToySet("x")), make([]byte, ivBytes))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	host.Put("scn-app/devices", other+".bin", seal(5))
	d.Sync()
	if len(d.rollbacks) != 0 {
		t.Fatal("no rollback yet")
	}

	r, _ := openForTest(t, st, host)
	host.Put("scn-app/devices", other+".bin", seal(3)) // an older valid file put back
	r.Sync()
	if !r.rollbacks[other+".bin"] {
		t.Error("the restarted device forgot counter 5, so it did not report the rollback")
	}
	if got := r.Status().Code; got != "rollback" {
		t.Errorf("status code %q, want rollback (SPEC.md §12)", got)
	}
}

func TestStoredConnectionNeedsNoTokenToBeRestored(t *testing.T) {
	st := NewMemoryStorage()
	d, _ := openForTest(t, st, reposynctest.New("me/sync-data"))
	if joined, _ := d.JoinFromLink("#repo=me/sync-data&secret="+testSecret, false); !joined {
		t.Fatal("link refused")
	}
	r, _ := openForTest(t, st, reposynctest.New("me/sync-data"))
	if r.Settings() == nil || r.Settings().Token != "" {
		t.Fatalf("settings %+v", r.Settings())
	}
	if got := r.Status().State; got != "needs-token" {
		t.Errorf("state %q, want needs-token", got)
	}
}

func TestDisconnectForgetsTheConnectionButKeepsTheIDAndCounters(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	st := NewMemoryStorage()
	d, _ := openForTest(t, st, host)
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	id := d.DeviceID
	d.Disconnect()
	if d.Settings() != nil {
		t.Error("still set up")
	}
	r, _ := openForTest(t, st, host)
	if r.Settings() != nil {
		t.Error("the connection came back after a restart")
	}
	if r.DeviceID != id {
		t.Error("the device id was forgotten")
	}
	if _, ok := st.Get(highestCountersKey("scn-app")); !ok {
		t.Error("the counters were forgotten")
	}
}

func TestADamagedConnectionOrCountersMeanNotSetUpNotACrash(t *testing.T) {
	for _, bad := range []string{"{", "[]", `{"repo":"bad","secret":"x"}`, `{"repo":"me/sync-data","project":"","secret":"short"}`} {
		st := NewMemoryStorage()
		st.Set(connectionKey("scn-app"), bad)
		st.Set(highestCountersKey("scn-app"), bad)
		d, _ := openForTest(t, st, reposynctest.New("me/sync-data"))
		if d.Settings() != nil {
			t.Errorf("%q was trusted", bad)
		}
	}
}

// What is stored is what the JavaScript package stores, so a store means the same in both. No secret in a message.
func TestStoredValuesUseTheJavaScriptShapes(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	st := NewMemoryStorage()
	d, _ := openForTest(t, st, host)
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	conn, _ := st.Get(connectionKey("scn-app"))
	for _, field := range []string{`"repo":"me/sync-data"`, `"project":"scn-app"`, `"secret":"`, `"token":"`, `"newSecretUnwritten":`} {
		if !strings.Contains(conn, field) {
			t.Errorf("connection %s lacks %s", "(redacted)", field)
		}
	}
	counters, _ := st.Get(highestCountersKey("scn-app"))
	if !strings.HasPrefix(counters, `{"datasets":[{"repo":"me/sync-data","project":"scn-app","highest":{"`+d.DeviceID+`":1}`) {
		t.Errorf("counters %s", counters)
	}
}

type failingStorage struct{ *MemoryStorage }

func (failingStorage) Set(string, string) error { return os.ErrPermission }

func TestAFailedSaveIsReportedAndDoesNotStopTheRound(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	st := NewMemoryStorage()
	d, app := openForTest(t, st, host)
	d.storage = failingStorage{st}
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	app.Add("one")
	d.MarkChanged()
	d.Sync()
	if d.Status().State != "ok" {
		t.Errorf("status %+v: a failed save must not stop syncing", d.Status())
	}
	if d.StorageError() == nil {
		t.Error("the failed save was not reported")
	}
}

// R6/R7: the secret a device just made exists only on that device until its first file is written. If the round
// fails (here the write is refused), a restart must still have that secret, or the first file's key is lost.
func TestTheSecretMadeByConnectSurvivesAFailedFirstRound(t *testing.T) {
	host := reposynctest.New("me/sync-data")
	host.FailPut.Status, host.FailPut.Times = 500, 1
	st := NewMemoryStorage()
	d, app := openForTest(t, st, host)
	app.Add("one")
	if err := d.Connect("me/sync-data", reposynctest.Token); err != nil {
		t.Fatal(err)
	}
	made := d.Settings().Secret
	r, _ := openForTest(t, st, host)
	if r.Settings() == nil || r.Settings().Secret != made {
		t.Fatalf("the restarted device lost the secret that Connect made: %+v", r.Settings())
	}
	if !r.Settings().NewSecretUnwritten {
		t.Error("it forgot that nothing was written with it yet, so R7 would not be applied to its first write")
	}
}

// mustEncode is the state of an app that cannot fail to encode, as the toy app cannot.
func mustEncode(t *testing.T, a App) []byte {
	t.Helper()
	b, err := a.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return b
}
