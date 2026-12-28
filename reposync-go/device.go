package reposync

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
)

// ErrStateFromNewerApp is what an App's Merge returns for a state it cannot read because it comes from a newer
// version of the app (a schema it does not know yet). Merge must have changed nothing. The device then treats the
// file like one of a newer format version: reports "update the app", skips it without merging, never overwrites it
// if it is its own, and carries on with the other files and with its own writes (SPEC.md §5). Any other error from
// Merge fails the round and holds back every later file until it stops happening. Wrap it with %w if you like:
// the check is errors.Is.
var ErrStateFromNewerApp = errors.New("the state comes from a newer version of the app")

// App is the part that belongs to the app: its whole state as bytes, and how to merge another device's state
// into it. The merge must be idempotent, commutative and associative (SPEC.md §1). The format never looks
// inside the state, so the app should start it with its own schema identifier (§5).
type App interface {
	// Encode returns the whole state. An error means the app could not produce it (a database that would not
	// read, say): nothing is written, the round fails as `unexpected`, and the change stays pending for the next
	// round. Never return a partial or empty state in place of an error: it would be sealed and published, and
	// other devices would merge it.
	Encode() ([]byte, error)
	Merge(state []byte) error
}

// Settings is what a device remembers about its connection. Nil until the device is set up.
type Settings struct {
	Repo, Project, Token, Secret string
	// NewSecretUnwritten: this device made the secret and has not written yet. Its first write re-lists (R7).
	NewSecretUnwritten bool
}

// Status is what a UI shows (SPEC.md §12). Code is stable; wording belongs to the app.
type Status struct {
	State      string
	Code       string
	Names      []string // up to 3 files, sorted, for the file-related codes
	CanReplace bool
	// Detail is the technical reason behind an error state (for example the network error's text), for an app's
	// log or a "details" line. It is never a secret: errors carry no token or key. Empty when there is no error.
	Detail string
	// RetryAt, for a rate limit: the device sends nothing before this time (SPEC.md §6, Errors). Zero otherwise.
	RetryAt time.Time
}

type skipped struct{ sha, kind string }

// Device is one replica. It is not safe for use from several goroutines: call it from one, as the scenarios do.
// A real app would add a lock and a timer around Sync; neither belongs to the format.
type Device struct {
	AppID    string
	DeviceID string
	App      App
	Client   *http.Client
	BaseURL  string
	// Clock is the time the rate-limit wait is counted in. NewDevice sets SystemClock; a test replaces it.
	Clock Clock

	settings *Settings

	// storage, when set (OpenDevice), keeps the connection, device id and counters across restarts.
	storage    Storage
	storageErr error

	// randRead makes the secret and newIV makes each write's IV. Both default to crypto/rand. R14: an app must
	// not replace newIV; it is a field only so that a test in this package can fix the IV.
	randRead io.Reader
	newIV    func() []byte

	etag, ownSHA string
	known        map[string]string  // file name -> sha already merged, or written by us
	unreadable   map[string]Outcome // file name -> wrong-key | damaged | malformed
	newer        map[string]bool
	skip         map[string]skipped // unusable files not to download again
	rollbacks    map[string]bool
	highest      map[string]uint64 // device id -> highest counter written or read (R11, R12)
	// dirty: this device has changes not yet written to its own file. It is saved (see setDirty), because an edit
	// made offline must still be published after a restart. Only a successful write clears it.
	dirty      bool
	lastPush   time.Time
	replaceOwn bool
	lastErr    *Error
	succeeded  bool

	// After a rate limit the device sends no request until rateLimitedUntil (SPEC.md §6, Errors).
	rateLimitedUntil time.Time
	rateLimitsInARow int
}

// NewDevice makes a device for one app. deviceID is 16 lowercase hex digits and is kept for the device's life.
func NewDevice(appID, deviceID string, app App, client *http.Client) *Device {
	d := &Device{AppID: appID, DeviceID: deviceID, App: app, Client: client, BaseURL: "https://api.github.com", Clock: SystemClock{}, randRead: rand.Reader}
	d.newIV = func() []byte {
		iv := make([]byte, ivBytes)
		if _, err := io.ReadFull(rand.Reader, iv); err != nil {
			panic(err) // no source of randomness: writing is unsafe, and there is no safe fallback
		}
		return iv
	}
	d.highest = map[string]uint64{}
	d.resetState()
	return d
}

func (d *Device) resetState() {
	d.etag, d.ownSHA = "", ""
	d.known = map[string]string{}
	d.unreadable = map[string]Outcome{}
	d.newer = map[string]bool{}
	d.skip = map[string]skipped{}
	d.rollbacks = map[string]bool{}
	d.replaceOwn, d.lastErr, d.succeeded = false, nil, false
	// Not dirty: forgetting what was read from a repository does not publish anything.
	d.lastPush = time.Time{}
	d.rateLimitedUntil, d.rateLimitsInARow = time.Time{}, 0
}

func (d *Device) ownName() string { return d.DeviceID + ".bin" }
func (d *Device) dir() string     { return devicesDir(d.settings.Project) }

// Settings returns the connection, or nil when the device is not set up.
func (d *Device) Settings() *Settings { return d.settings }

// MarkChanged tells the device that the app changed its own state, so the next round writes. The app calls it
// after its own edits and never after a merge (R8).
func (d *Device) MarkChanged() { d.setDirty(true) }

// HasUnpublishedChanges says whether this device has changes it has not yet written to its own file. Status cannot
// say: it answers for the whole repository, and can report another device's unusable file while this device's own
// write went through. Saved across restarts when the device has storage (OpenDevice).
func (d *Device) HasUnpublishedChanges() bool { return d.dirty }

// LastPush is when this device last wrote its own file, by its Clock. Zero until it has, since this start or the
// last change of connection.
func (d *Device) LastPush() time.Time { return d.lastPush }

func (d *Device) ctx() Context {
	return Context{AppID: d.AppID, Project: d.settings.Project, DeviceID: d.DeviceID}
}

func (d *Device) transport() *Transport {
	return &Transport{BaseURL: d.BaseURL, Repo: d.settings.Repo, Token: d.settings.Token, Client: d.Client, Clock: d.Clock}
}

func (d *Device) newSecret() (string, error) {
	b := make([]byte, 16)
	if _, err := io.ReadFull(d.randRead, b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil // 22 characters, 128 bits (R2)
}

var tokenRe = regexp.MustCompile(`^[A-Za-z0-9_]{20,}$`)

// JoinFromLink takes the secret and repository from a sync link (§7): the whole link or just its "#..." part.
// joined is false for a link that is not valid. The token is never in a link.
//
// It refuses (link-replaces-connection) when this device is already set up with a different repository, project or
// key, unless replaceConnection is true: the old key may exist nowhere else, and without it the files already in the
// repository cannot be read. The app asks the user, then calls again with replaceConnection.
func (d *Device) JoinFromLink(link string, replaceConnection bool) (joined bool, err error) {
	if i := strings.Index(link, "#"); i >= 0 {
		link = link[i+1:]
	}
	q, err := url.ParseQuery(link)
	if err != nil {
		return false, nil
	}
	repo, secret, project := q.Get("repo"), q.Get("secret"), q.Get("project") // no project: the repository root
	host := q.Get("host")
	if (host != "" && host != "github") || !validRepo(repo) || !validSecret(secret) || !validProject(project) {
		return false, nil
	}
	if s := d.settings; s != nil {
		if s.Repo == repo && s.Secret == secret && s.Project == project {
			return true, nil
		}
		if !replaceConnection {
			return false, refuse("link-replaces-connection", "the link would replace this device's connection")
		}
	}
	token := ""
	if d.settings != nil && d.settings.Repo == repo {
		token = d.settings.Token
	}
	d.resetState()
	d.settings = &Settings{Repo: repo, Project: project, Secret: secret, Token: token}
	d.saveConnection()
	return true, nil
}

// Connect is the user entering a repository and token. It is the one explicit action that may make a new secret
// (R6), and it refuses to when the repository already holds snapshots this device could not read (R5). It then
// runs the first round. Errors in that round are not returned: they are the Status.
//
// Changes not yet published stay marked (HasUnpublishedChanges), so the first round writes them.
func (d *Device) Connect(repo, token string) error {
	repo, token = strings.TrimSpace(repo), strings.TrimSpace(token)
	if !validRepo(repo) {
		return &Error{Code: "invalid-repo", Kind: "input"}
	}
	if !tokenRe.MatchString(token) {
		return &Error{Code: "invalid-token", Kind: "input"}
	}
	existing := d.settings
	project := d.AppID // an app SHOULD default project to its appId (§2)
	if existing != nil && existing.Repo == repo {
		project = existing.Project
	}
	t := &Transport{BaseURL: d.BaseURL, Repo: repo, Token: token, Client: d.Client, Clock: d.Clock}
	if _, err := t.Verify(); err != nil {
		return err
	}
	same := existing != nil && existing.Repo == repo && existing.Project == project
	if !same {
		files, _, _, err := t.List(devicesDir(project), "")
		if err != nil {
			return err
		}
		for _, f := range files {
			if snapshotRe.MatchString(f.Name) {
				return &Error{Code: "repo-has-data"}
			}
		}
	}
	d.resetState()
	if same {
		d.settings = &Settings{Repo: repo, Project: project, Token: token, Secret: existing.Secret, NewSecretUnwritten: existing.NewSecretUnwritten}
	} else {
		secret, err := d.newSecret()
		if err != nil {
			return err
		}
		d.settings = &Settings{Repo: repo, Project: project, Token: token, Secret: secret, NewSecretUnwritten: true}
	}
	d.saveConnection() // before the round: a crash during it must not lose the secret this device just made
	d.Sync()
	return nil
}

func (d *Device) highestKey(device string) string {
	return d.settings.Repo + "\x00" + d.settings.Project + "\x00" + device
}

// recordCounter remembers the highest counter for a device and says whether this one is below it (R12). An equal
// counter is not a rollback, and a rollback never lowers the remembered value.
func (d *Device) recordCounter(device string, counter uint64) (rollback bool) {
	key := d.highestKey(device)
	before := d.highest[key]
	if counter < before {
		return true
	}
	if counter > before {
		d.highest[key] = counter
		d.saveCounters()
	}
	return false
}

func isSnapshot(name string) bool { return snapshotRe.MatchString(name) }

// pull reads the other devices' files and merges them. It never writes.
func (d *Device) pull() error {
	t := d.transport()
	files, etag, unchanged, err := t.List(d.dir(), d.etag)
	if err != nil {
		return err
	}
	if unchanged {
		return nil
	}
	// The ETag is kept only once every file has been downloaded and merged (end of this function). Stored earlier,
	// a failed download would leave it behind, the next listing would answer "unchanged", and the file would not
	// be tried again until some other device wrote.
	var snapshots []RemoteFile
	for _, f := range files {
		if isSnapshot(f.Name) {
			snapshots = append(snapshots, f)
		}
	}
	own := ""
	for _, f := range snapshots {
		if f.Name == d.ownName() {
			own = f.SHA
		}
	}
	d.ownSHA = own
	if own == "" {
		d.setDirty(true) // this device has published nothing yet
	}
	d.unreadable = map[string]Outcome{}
	d.newer = map[string]bool{}
	present := map[string]bool{}
	for _, f := range snapshots {
		present[f.Name] = true
	}
	for name := range d.rollbacks {
		if !present[name] {
			delete(d.rollbacks, name)
		}
	}
	for _, f := range snapshots {
		if d.known[f.Name] == f.SHA {
			continue
		}
		if s, ok := d.skip[f.Name]; ok && s.sha == f.SHA {
			// Already found unusable at this version of the file: report it, do not download it again.
			if s.kind == string(Newer) {
				d.newer[f.Name] = true
			} else {
				d.unreadable[f.Name] = Outcome(s.kind)
			}
			continue
		}
		raw, err := t.Read(f)
		if err != nil {
			return err
		}
		ctx := d.ctx()
		ctx.DeviceID = strings.TrimSuffix(f.Name, ".bin") // the file is bound to the device it is named for
		outcome, counter, state := Open(d.settings.Secret, ctx, raw)
		if outcome != OK {
			if outcome == Newer {
				d.newer[f.Name] = true // never read as ours, never overwritten
			} else {
				d.unreadable[f.Name] = outcome
			}
			d.skip[f.Name] = skipped{f.SHA, string(outcome)}
			continue
		}
		delete(d.skip, f.Name)
		if d.recordCounter(ctx.DeviceID, counter) {
			d.rollbacks[f.Name] = true
			if f.Name == d.ownName() {
				d.setDirty(true) // our own file went back: publishing again with a higher counter repairs it
			}
		} else {
			delete(d.rollbacks, f.Name)
		}
		// Merging even a rolled-back state is harmless: the merge is idempotent (§1).
		if err := d.App.Merge(state); err != nil {
			if errors.Is(err, ErrStateFromNewerApp) {
				// Handled like a file of a newer format version: skipped, remembered by sha, never overwritten
				// if ours (R3). The app update that can read it restarts the device, which forgets the skip.
				d.newer[f.Name] = true
				d.skip[f.Name] = skipped{f.SHA, string(Newer)}
				continue
			}
			return &Error{Code: "unexpected", Detail: err.Error()}
		}
		d.known[f.Name] = f.SHA
	}
	d.etag = etag
	// We never overwrite our own file silently: it may hold data nothing else has (R3).
	if d.replaceOwn {
		if _, ok := d.unreadable[d.ownName()]; ok {
			delete(d.unreadable, d.ownName())
			d.setDirty(true)
		}
	}
	return nil
}

// ownFileProblem: our own published file exists but cannot be used. Returns the outcome, or "".
func (d *Device) ownFileProblem() Outcome {
	if d.newer[d.ownName()] {
		return Newer
	}
	return d.unreadable[d.ownName()]
}

// keyInDoubt is R13: no file of our own, no other device's file read, and another file fails the key check.
func (d *Device) keyInDoubt() bool {
	// A device that made its secret is R7's case: its first write re-lists and reports repo-has-data.
	if d.ownSHA != "" || d.settings.NewSecretUnwritten {
		return false
	}
	return !d.othersRead() && d.othersWrongKey()
}

func (d *Device) othersRead() bool {
	for name := range d.known {
		if name != d.ownName() {
			return true
		}
	}
	return false
}

func (d *Device) othersWrongKey() bool {
	for name, outcome := range d.unreadable {
		if name != d.ownName() && outcome == WrongKey {
			return true
		}
	}
	return false
}

// mayWrite is every reason to hold back a write that comes from what the device has read (R3, R13): its own file is
// unreadable or newer, or its key is in doubt. A round checks it before pushing, and the R4 retry checks it again,
// because the pull between the conflict and the retry can change the answer.
func (d *Device) mayWrite() bool { return d.ownFileProblem() == "" && !d.keyInDoubt() }

func (d *Device) push() error {
	t := d.transport()
	name := d.ownName()
	// R7: a device that made its secret lists again right before its first write and stops if another device
	// has published meanwhile. It narrows the race; R6 is the real guard.
	if d.settings.NewSecretUnwritten && d.ownSHA == "" {
		files, _, _, err := t.List(d.dir(), "")
		if err != nil {
			return err
		}
		for _, f := range files {
			if isSnapshot(f.Name) && f.Name != name {
				return &Error{Code: "repo-has-data"}
			}
		}
	}
	for attempt := 0; attempt < 2; attempt++ {
		// R11: one more than the highest counter written, or read from our own file in pull.
		counter := d.highest[d.highestKey(d.DeviceID)] + 1
		state, err := d.App.Encode()
		if err != nil {
			return &Error{Code: "unexpected", Detail: "encoding the state: " + err.Error()}
		}
		content, err := Seal(d.settings.Secret, d.ctx(), counter, state, d.newIV())
		if err != nil {
			return &Error{Code: "unexpected", Detail: err.Error()}
		}
		sha, err := t.Write(d.dir(), name, content, d.ownSHA, "Sync from device "+d.DeviceID[:8])
		if err != nil {
			// R4: our idea of the file's version was stale. Merge what is there and try once more; a second
			// failure ends the round without a loop.
			if e, ok := err.(*Error); ok && e.Code == "conflict" && attempt == 0 {
				d.etag = ""
				if err := d.pull(); err != nil {
					return err
				}
				// What that pull read can forbid the retry: our own file may now be newer or unreadable, which
				// R3 says is never overwritten. Stop without writing; the status says why, and the change stays
				// pending for when the user acts.
				if !d.mayWrite() {
					return nil
				}
				continue
			}
			return err
		}
		d.ownSHA = sha
		d.known[name] = sha
		d.recordCounter(d.DeviceID, counter)
		delete(d.rollbacks, name)
		if d.settings.NewSecretUnwritten {
			d.settings.NewSecretUnwritten = false
			d.saveConnection()
		}
		d.setDirty(false)
		d.lastPush = d.Clock.Now()
		d.replaceOwn = false
		return nil
	}
	return nil
}

// Sync runs one round: merge what others published, then publish our changes if there are any (R8). A failure
// does not lose local data; it becomes the Status.
func (d *Device) Sync() {
	if d.settings == nil || d.settings.Token == "" {
		return
	}
	// Held off by a rate limit: send nothing until the time is up (the status keeps saying rate-limited).
	if d.Clock.Now().Before(d.rateLimitedUntil) {
		return
	}
	err := d.pull()
	if err == nil && d.dirty && d.mayWrite() {
		err = d.push()
	}
	if err == nil {
		d.lastErr, d.succeeded = nil, true
		d.rateLimitedUntil, d.rateLimitsInARow = time.Time{}, 0
		return
	}
	if e, ok := err.(*Error); ok {
		d.lastErr = e
		if e.Code == "rate-limited" {
			d.holdOff(e)
		}
	} else {
		d.lastErr = &Error{Code: "unexpected", Detail: err.Error()}
	}
}

// holdOff sets how long to send nothing after a rate limit (SPEC.md §6, Errors): the time the host gave; else the
// unstated wait, doubling for each rate limit in a row up to its cap. No wait is under a second or over the overall
// cap. The values are in shared/timings.json, through the generated timings.go.
func (d *Device) holdOff(e *Error) {
	d.rateLimitsInARow++
	wait := min(RateLimitUnstatedWait<<(d.rateLimitsInARow-1), RateLimitUnstatedWaitCap)
	if e.RetryAfterStated {
		wait = e.RetryAfter
	}
	wait = min(max(wait, time.Second), RateLimitWaitCap)
	d.rateLimitedUntil = d.Clock.Now().Add(wait)
}

// ReplaceOwnFile is the user's explicit choice to publish over our own unreadable file (R3). Whatever it holds
// is lost from the repository; this device's data is not. Never for a newer-version file.
func (d *Device) ReplaceOwnFile() {
	switch d.ownFileProblem() {
	case Damaged, Malformed, WrongKey:
		d.replaceOwn = true
		delete(d.unreadable, d.ownName())
		d.setDirty(true)
		d.Sync()
		d.replaceOwn = false
	}
}

func (d *Device) names(of func(name string) bool, from []string) []string {
	var out []string
	for _, n := range from {
		if of(n) {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	if len(out) > 3 {
		out = out[:3]
	}
	return out
}

func (d *Device) unreadableNames(outcome Outcome) []string {
	var all []string
	for n := range d.unreadable {
		all = append(all, n)
	}
	return d.names(func(n string) bool { return d.unreadable[n] == outcome }, all)
}

// Status chooses the first row of SPEC.md §12 that applies. The order matters: several conditions can hold at once.
func (d *Device) Status() Status {
	if d.settings == nil {
		return Status{State: "not-set-up", Code: "not-set-up"}
	}
	if d.settings.Token == "" {
		return Status{State: "needs-token", Code: "needs-token"}
	}
	if d.lastErr != nil {
		state := "error"
		if d.lastErr.Kind == "network" {
			state = "offline"
		}
		status := Status{State: state, Code: d.lastErr.Code, Detail: d.lastErr.Detail}
		if d.lastErr.Code == "rate-limited" {
			status.RetryAt = d.rateLimitedUntil
		}
		return status
	}
	switch d.ownFileProblem() {
	case Newer:
		return Status{State: "needs-app-update", Code: "own-file-newer"}
	case Damaged:
		return Status{State: "own-file-unreadable", Code: "own-file-damaged", CanReplace: true}
	case Malformed:
		return Status{State: "own-file-unreadable", Code: "own-file-malformed", CanReplace: true}
	case WrongKey:
		// Do other devices' files read with this key? If so the key is right and only our old file is stale; if
		// none do and some fail the key check, this device's key is the wrong one.
		if d.othersWrongKey() && !d.othersRead() {
			return Status{State: "own-file-unreadable", Code: "key-mismatch"}
		}
		code := "own-file-unchecked"
		if d.othersRead() {
			code = "own-file-old-key"
		}
		return Status{State: "own-file-unreadable", Code: code, CanReplace: true}
	}
	if len(d.newer) > 0 {
		return Status{State: "needs-app-update", Code: "newer-file"}
	}
	if len(d.unreadable) > 0 {
		if wrong := d.unreadableNames(WrongKey); len(wrong) > 0 {
			// Without a readable file of its own this device has nothing that agrees with its key.
			_, ownUnreadable := d.unreadable[d.ownName()]
			if d.ownSHA == "" || ownUnreadable {
				return Status{State: "error", Code: "this-device-key", Names: wrong}
			}
			// Our own file reads, so the keys differ, but with two devices the right one and the wrong one see
			// exactly this. Only when another device's file also reads does our key agree with someone, which
			// makes the odd one out the likely culprit.
			code := "keys-differ"
			if d.othersRead() {
				code = "other-device-key"
			}
			return Status{State: "error", Code: code, Names: wrong}
		}
		if damaged := d.unreadableNames(Damaged); len(damaged) > 0 {
			return Status{State: "error", Code: "damaged-file", Names: damaged}
		}
		return Status{State: "error", Code: "malformed-file", Names: d.unreadableNames(Malformed)}
	}
	if len(d.rollbacks) > 0 {
		var all []string
		for n := range d.rollbacks {
			all = append(all, n)
		}
		return Status{State: "rollback", Code: "rollback", Names: d.names(func(string) bool { return true }, all)}
	}
	if !d.succeeded {
		return Status{State: "syncing", Code: "syncing"}
	}
	return Status{State: "ok", Code: "ok"}
}

// String lets a Status print readably in test output.
func (s Status) String() string { return fmt.Sprintf("%s/%s %v", s.State, s.Code, s.Names) }
