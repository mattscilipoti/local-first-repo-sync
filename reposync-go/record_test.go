package reposync

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

const (
	testSecret = "AAECAwQFBgcICQoLDA0ODw"
	otherKey   = "AAECAwQFBgcICQoLDA0ODg"
)

func connected(t *testing.T, project string) *Device {
	t.Helper()
	d := NewDevice("scn-app", "aaaaaaaaaaaaaaaa", NewToySet(), &http.Client{})
	link := "#repo=me/sync-data&secret=" + testSecret
	if project != "" {
		link += "&project=" + project
	}
	if joined, _ := d.JoinFromLink(link, false); !joined {
		t.Fatal("link refused")
	}
	return d
}

func goodRecord(t *testing.T) map[string]any {
	t.Helper()
	rec := connected(t, "scn-app").BuildRecoveryRecord("https://example.org/", time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var m map[string]any
	if err := json.Unmarshal(rec.JSON(), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func marshal(t *testing.T, m map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func code(err error) string {
	if e, ok := err.(*Error); ok {
		return e.Code
	}
	if err == nil {
		return ""
	}
	return "threw " + err.Error()
}

func TestRecordRoundTripsAndDescribesFormatV2(t *testing.T) {
	d := connected(t, "scn-app")
	rec := d.BuildRecoveryRecord("https://example.org/", time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	if rec.Schema != RecordSchema || rec.Format.Version != 2 || rec.Format.KDF != "HKDF-SHA256" || rec.KeyGeneration != 1 {
		t.Errorf("unexpected record %+v", rec)
	}
	if rec.CreatedAt != "2026-12-17T09:00:00.000Z" {
		t.Errorf("createdAt %q", rec.CreatedAt)
	}
	back, err := ParseRecoveryRecord(rec.JSON())
	if err != nil {
		t.Fatal(err)
	}
	if *back != *rec {
		t.Errorf("round trip changed the record:\n%+v\n%+v", back, rec)
	}
}

// R9 and §12: a schema or format version we do not know is "unsupported"; anything else wrong is "invalid".
func TestRecordIsRefusedWithTheRightCode(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(m map[string]any)
		want   string
	}{
		{"older schema", func(m map[string]any) { m["schema"] = "local-first-recovery/1" }, "record-unsupported"},
		{"newer schema", func(m map[string]any) { m["schema"] = "local-first-recovery/3" }, "record-unsupported"},
		{"unknown format version", func(m map[string]any) { m["format"] = map[string]any{"version": 3} }, "record-unsupported"},
		{"no format", func(m map[string]any) { delete(m, "format") }, "record-unsupported"},
		// R10: the descriptive fields may not contradict the version, so a tampered record cannot steer the key.
		{"kdf contradicts", func(m map[string]any) { m["format"].(map[string]any)["kdf"] = "PBKDF2-SHA256" }, "record-invalid"},
		{"salt contradicts", func(m map[string]any) { m["format"].(map[string]any)["salt"] = "squirrel-tracks-github-sync-v1" }, "record-invalid"},
		{"cipher contradicts", func(m map[string]any) { m["format"].(map[string]any)["cipher"] = "AES-128-GCM" }, "record-invalid"},
		{"ivBytes contradicts", func(m map[string]any) { m["format"].(map[string]any)["ivBytes"] = 16 }, "record-invalid"},
		{"tagBytes contradicts", func(m map[string]any) { m["format"].(map[string]any)["tagBytes"] = 12 }, "record-invalid"},
		{"keyCheckBytes contradicts", func(m map[string]any) { m["format"].(map[string]any)["keyCheckBytes"] = 8 }, "record-invalid"},
		{"bad repo", func(m map[string]any) { m["repo"] = "nonsense" }, "record-invalid"},
		{"short secret", func(m map[string]any) { m["secret"] = "short" }, "record-invalid"},
		{"bad project", func(m map[string]any) { m["project"] = "../x" }, "record-invalid"},
		{"bad app", func(m map[string]any) { m["app"] = "Not An App" }, "record-invalid"},
		{"other host", func(m map[string]any) { m["host"] = "gitlab" }, "record-invalid"},
		{"key generation 2", func(m map[string]any) { m["keyGeneration"] = 2 }, "record-invalid"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m := goodRecord(t)
			c.mutate(m)
			if _, err := ParseRecoveryRecord(marshal(t, m)); code(err) != c.want {
				t.Errorf("got %q, want %q", code(err), c.want)
			}
		})
	}
	if code(func() error { _, err := ParseRecoveryRecord([]byte("{nope")); return err }()) != "record-unsupported" {
		t.Error("text that is not JSON must be unsupported")
	}
}

func TestDescriptiveFormatFieldsMayBeLeftOut(t *testing.T) {
	m := goodRecord(t)
	m["format"] = map[string]any{"version": 2}
	delete(m, "keyGeneration")
	delete(m, "host")
	rec, err := ParseRecoveryRecord(marshal(t, m))
	if err != nil {
		t.Fatal(err)
	}
	// The version alone decides every parameter (R10): the parsed record carries the right ones.
	if rec.Format != recordFormat || rec.KeyGeneration != 1 || rec.Host != "github" {
		t.Errorf("%+v", rec)
	}
}

func TestJoinFromRecord(t *testing.T) {
	fresh := func() *Device { return NewDevice("scn-app", "bbbbbbbbbbbbbbbb", NewToySet(), &http.Client{}) }
	raw := goodRecord(t)

	d := fresh()
	if err := d.JoinFromRecord(marshal(t, raw), false); err != nil {
		t.Fatal(err)
	}
	s := d.Settings()
	if s.Repo != "me/sync-data" || s.Project != "scn-app" || s.Secret != testSecret || s.Token != "" {
		t.Errorf("restored %+v", s)
	}
	if st := d.Status(); st.Code != "needs-token" {
		t.Errorf("a restored device needs a token, got %v", st)
	}

	// Another app's record could never read this app's files.
	other := goodRecord(t)
	other["app"] = "different-app"
	if c := code(fresh().JoinFromRecord(marshal(t, other), false)); c != "record-wrong-app" {
		t.Errorf("wrong app: %q", c)
	}

	// A device that already syncs is not switched to another key by a record, unless the user chose it.
	moved := goodRecord(t)
	moved["secret"] = otherKey
	if c := code(d.JoinFromRecord(marshal(t, moved), false)); c != "record-replaces-connection" || d.Settings().Secret != testSecret {
		t.Errorf("replaces connection: %q, secret %q", c, d.Settings().Secret)
	}
	if err := d.JoinFromRecord(marshal(t, moved), true); err != nil || d.Settings().Secret != otherKey {
		t.Errorf("confirmed replace: %v, secret %q", err, d.Settings().Secret)
	}
	// The same connection again is not a replacement.
	if err := d.JoinFromRecord(marshal(t, moved), false); err != nil {
		t.Errorf("same connection: %v", err)
	}
}

func TestSyncLinkRoundTrips(t *testing.T) {
	for _, project := range []string{"scn-app", "deliverd/picr", ""} {
		d := connected(t, project)
		link := d.SyncLink("https://example.org/app")
		want := "https://example.org/app#repo=me%2Fsync-data"
		if project != "" {
			want += "&project=" + strings.ReplaceAll(project, "/", "%2F")
		}
		want += "&secret=" + testSecret
		if link != want {
			t.Errorf("link %q, want %q", link, want)
		}
		if strings.Contains(link, "token") || strings.Contains(link, "appId") {
			t.Error("a link never carries a token or the appId")
		}
		joined := NewDevice("scn-app", "cccccccccccccccc", NewToySet(), &http.Client{})
		if ok, _ := joined.JoinFromLink(link, false); !ok || *joined.Settings() != *d.Settings() {
			t.Errorf("joining %q gave %+v, want %+v", link, joined.Settings(), d.Settings())
		}
	}
	if NewDevice("scn-app", "aaaaaaaaaaaaaaaa", NewToySet(), nil).SyncLink("x") != "" {
		t.Error("a device that is not set up has no link")
	}
}
