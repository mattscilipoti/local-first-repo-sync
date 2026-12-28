package reposync

import (
	"encoding/json"
	"net/url"
	"strings"
	"time"
)

// RecordSchema is the recovery record's schema (SPEC.md §8). A different schema is never read (R9).
const RecordSchema = "local-first-recovery/2"

// The descriptive format block of a version 2 record. R10: these values are only checked against what the
// version means; no parameter is ever taken from a record. The salt and sizes used for keys come from format.go.
var recordFormat = RecordFormat{Version: formatVersion, KDF: "HKDF-SHA256", Salt: hkdfSalt, Cipher: "AES-256-GCM", IVBytes: ivBytes, TagBytes: tagBytes, KeyCheckBytes: keyCheckBytes}

// RecordFormat is the "format" object of a record.
type RecordFormat struct {
	Version       int    `json:"version"`
	KDF           string `json:"kdf"`
	Salt          string `json:"salt"`
	Cipher        string `json:"cipher"`
	IVBytes       int    `json:"ivBytes"`
	TagBytes      int    `json:"tagBytes"`
	KeyCheckBytes int    `json:"keyCheckBytes"`
}

// RecoveryRecord is what the user saves outside the device, the repository and any AI conversation, for example
// in a password manager. It holds the secret: never log it, send it anywhere or put it in synced state.
type RecoveryRecord struct {
	Schema        string       `json:"schema"`
	App           string       `json:"app"`
	AppURL        string       `json:"appUrl"`
	Host          string       `json:"host"`
	Repo          string       `json:"repo"`
	Project       string       `json:"project"`
	Secret        string       `json:"secret"`
	KeyGeneration int          `json:"keyGeneration"`
	Format        RecordFormat `json:"format"`
	CreatedAt     string       `json:"createdAt"`
}

// BuildRecoveryRecord is the record for this device's connection. It is nil until the device is set up.
func (d *Device) BuildRecoveryRecord(appURL string, now time.Time) *RecoveryRecord {
	s := d.settings
	if s == nil {
		return nil
	}
	return &RecoveryRecord{
		Schema: RecordSchema, App: d.AppID, AppURL: appURL, Host: "github", Repo: s.Repo, Project: s.Project,
		Secret: s.Secret, KeyGeneration: 1, Format: recordFormat, CreatedAt: now.UTC().Format("2006-01-02T15:04:05.000Z"),
	}
}

// JSON is the record as the file the user keeps.
func (r *RecoveryRecord) JSON() []byte {
	b, _ := json.MarshalIndent(r, "", "  ")
	return b
}

func refuse(code, detail string) *Error { return &Error{Code: code, Kind: "input", Detail: detail} }

// ParseRecoveryRecord reads and validates a record. The error is "record-unsupported" when the schema or format
// version is one this code does not know (R9), and "record-invalid" for anything else wrong with it (R10 included),
// as SPEC.md §12 says.
func ParseRecoveryRecord(raw []byte) (*RecoveryRecord, error) {
	// Fields are pointers where "absent" must differ from "zero": the format block's descriptive fields may be
	// left out, a keyGeneration left out means 1, and a host left out means github.
	var in struct {
		Schema        string  `json:"schema"`
		App           string  `json:"app"`
		AppURL        string  `json:"appUrl"`
		Host          *string `json:"host"`
		Repo          string  `json:"repo"`
		Project       string  `json:"project"`
		Secret        string  `json:"secret"`
		KeyGeneration *int    `json:"keyGeneration"`
		Format        *struct {
			Version       *int    `json:"version"`
			KDF           *string `json:"kdf"`
			Salt          *string `json:"salt"`
			Cipher        *string `json:"cipher"`
			IVBytes       *int    `json:"ivBytes"`
			TagBytes      *int    `json:"tagBytes"`
			KeyCheckBytes *int    `json:"keyCheckBytes"`
		} `json:"format"`
		CreatedAt string `json:"createdAt"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, refuse("record-unsupported", "not a recovery record")
	}
	if in.Schema != RecordSchema {
		return nil, refuse("record-unsupported", "not a recovery record, or from a newer version")
	}
	if in.Format == nil || in.Format.Version == nil || *in.Format.Version != formatVersion {
		return nil, refuse("record-unsupported", "a file format this code cannot read")
	}
	// R10: a record whose descriptive fields contradict its version is refused, so a tampered record cannot
	// look as if it redirected key derivation.
	f := in.Format
	if (f.KDF != nil && *f.KDF != recordFormat.KDF) || (f.Salt != nil && *f.Salt != recordFormat.Salt) ||
		(f.Cipher != nil && *f.Cipher != recordFormat.Cipher) || (f.IVBytes != nil && *f.IVBytes != recordFormat.IVBytes) ||
		(f.TagBytes != nil && *f.TagBytes != recordFormat.TagBytes) || (f.KeyCheckBytes != nil && *f.KeyCheckBytes != recordFormat.KeyCheckBytes) {
		return nil, refuse("record-invalid", "the format does not match its version")
	}
	if !appIDRe.MatchString(in.App) {
		return nil, refuse("record-invalid", "no valid app")
	}
	if in.Host != nil && *in.Host != "github" {
		return nil, refuse("record-invalid", "a host this code cannot use")
	}
	if !validRepo(in.Repo) {
		return nil, refuse("record-invalid", "no valid repository")
	}
	if !validProject(in.Project) {
		return nil, refuse("record-invalid", "a project folder this code cannot use")
	}
	if !validSecret(in.Secret) {
		return nil, refuse("record-invalid", "no valid secret")
	}
	if in.KeyGeneration != nil && *in.KeyGeneration != 1 {
		return nil, refuse("record-invalid", "a key version this code cannot read")
	}
	return &RecoveryRecord{
		Schema: RecordSchema, App: in.App, AppURL: in.AppURL, Host: "github", Repo: in.Repo, Project: in.Project,
		Secret: in.Secret, KeyGeneration: 1, Format: recordFormat, CreatedAt: in.CreatedAt,
	}, nil
}

// JoinFromRecord restores the key and repository from a record, with no link. A record carries the key, so the
// "repository already holds data" refusal does not apply. The token is kept for the same repository; otherwise
// a new one is asked for (Connect).
//
// It refuses (record-replaces-connection) when this device is already set up with a different repository,
// project or key, unless replaceConnection is true: a record is for a device that has lost its connection, and
// on one that syncs, restoring is usually a mistake (SPEC.md §12). The deliberate case is a device whose key
// is wrong; the app asks the user, then passes replaceConnection.
func (d *Device) JoinFromRecord(raw []byte, replaceConnection bool) error {
	rec, err := ParseRecoveryRecord(raw)
	if err != nil {
		return err
	}
	// The appId is part of the key, so another app's record could never read this app's files.
	if rec.App != d.AppID {
		return refuse("record-wrong-app", "the record belongs to a different app")
	}
	s := d.settings
	same := s != nil && s.Repo == rec.Repo && s.Project == rec.Project && s.Secret == rec.Secret
	if s != nil && !same && !replaceConnection {
		return refuse("record-replaces-connection", "restoring would replace this device's connection")
	}
	// replaceConnection is passed on: the refusal above has already decided, with the record's own code.
	joined, err := d.JoinFromLink("#"+linkParams(rec.Repo, rec.Project, rec.Secret), replaceConnection)
	if err != nil {
		return err
	}
	if !joined {
		return refuse("record-invalid", "the record could not be used as a link")
	}
	// JoinFromLink starts afresh when the key changes; resume if a token is still known.
	if d.settings.Token != "" {
		d.Sync()
	}
	return nil
}

// linkParams is the fragment of a link in the order SPEC.md §7 gives: repo, project (omitted when empty), secret.
func linkParams(repo, project, secret string) string {
	parts := []string{"repo=" + url.QueryEscape(repo)}
	if project != "" {
		parts = append(parts, "project="+url.QueryEscape(project))
	}
	return strings.Join(append(parts, "secret="+url.QueryEscape(secret)), "&")
}

// SyncLink is the link another device opens (SPEC.md §7): baseURL, then "#" and the fields. It carries the
// repository and the key, never the token or the appId, so anyone holding it and read access to the repository
// can decrypt. It is empty when the device is not set up.
func (d *Device) SyncLink(baseURL string) string {
	s := d.settings
	if s == nil {
		return ""
	}
	return baseURL + "#" + linkParams(s.Repo, s.Project, s.Secret)
}
