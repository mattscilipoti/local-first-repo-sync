// Command demo is a small terminal app for watching the Go reference sync through a real GitHub repository, and
// for telling a sync problem from a working sync. It is an example of how an app such as the picr TUI uses the
// package: it owns its data (a set of numbered notes), calls MarkChanged after its own edits, and runs Sync.
//
//	go run ./cmd/demo --label A                  start sync (makes a new secret); `link` prints the sync link
//	go run ./cmd/demo --label B --link '<link>'  a second device (another terminal) joins with that link
//	go run ./cmd/demo --selftest                 two devices in one process, every check printed, exit 1 on a failure
//
// Why the data is numbered: every note is "<label>-<n>", counted from 1 per device. A device that is missing one
// of another device's notes shows a gap (A-1, A-3), which a working sync never leaves, so `check` can say "sync is
// broken" and not just "the lists differ". `repo` decrypts every device's file in the repository and compares the
// union of their notes with this device's, so a note that is in the repository but not here (a failed merge) is
// told apart from one that is here but not yet published (a round has not run).
//
// Safety: it writes commits, so it refuses a repository that is public or whose name lacks "test". The token is
// read from REPO_SYNC_TEST_TOKEN, never from an argument (process lists show arguments) and never printed. The
// storage file (--dir) holds the token and the secret, mode 0600: this is a test tool, use it with a test
// repository. Not independently security-reviewed, like the rest of the project.
package main

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	reposync "github.com/mattscilipoti/local-first-repo-sync/reposync-go"
)

// schema starts the app's state (SPEC.md §5: the format never looks inside it, so the app says what version it is).
// A state with a higher version is one this build cannot read: Merge declines it and says so, and the device reports
// "update the app" instead of failing (ErrStateFromNewerApp).
const schema = "repo-sync-demo/1"

type note struct {
	ID   string `json:"id"` // "<label>-<n>"
	By   string `json:"by"`
	N    int    `json:"n"`
	Text string `json:"text"`
	At   string `json:"at"`
}

// notesApp is the app's data: notes by id, merged by union. Union is idempotent, commutative and associative, as
// SPEC.md §1 requires; notes are never deleted here, which keeps the demo's gap check meaningful.
type notesApp struct{ byID map[string]note }

func newNotesApp() *notesApp { return &notesApp{byID: map[string]note{}} }

type wireState struct {
	Schema string `json:"schema"`
	Notes  []note `json:"notes"`
}

func (a *notesApp) Encode() ([]byte, error) {
	return json.Marshal(wireState{Schema: schema, Notes: a.sorted()})
}

func (a *notesApp) Merge(state []byte) error {
	s, err := decode(state)
	if err != nil {
		return err
	}
	for _, n := range s.Notes {
		a.byID[n.ID] = n
	}
	return nil
}

// decode reads a state and checks its schema before anything is merged, so a state from a newer app changes nothing.
func decode(state []byte) (wireState, error) {
	var s wireState
	if err := json.Unmarshal(state, &s); err != nil {
		return s, fmt.Errorf("not a state of this app: %w", err)
	}
	if s.Schema == schema {
		return s, nil
	}
	if version, ok := strings.CutPrefix(s.Schema, "repo-sync-demo/"); ok {
		if v, err := strconv.Atoi(version); err == nil && v > 1 {
			return s, reposync.ErrStateFromNewerApp
		}
	}
	return s, fmt.Errorf("unknown schema %q", s.Schema)
}

func (a *notesApp) sorted() []note {
	out := make([]note, 0, len(a.byID))
	for _, n := range a.byID {
		out = append(out, n)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].By != out[j].By {
			return out[i].By < out[j].By
		}
		return out[i].N < out[j].N
	})
	return out
}

// nextN is the number for this device's next note: one more than its highest, so a returning device carries on.
func (a *notesApp) nextN(label string) int {
	highest := 0
	for _, n := range a.byID {
		if n.By == label && n.N > highest {
			highest = n.N
		}
	}
	return highest + 1
}

// authorReport says, for one device's notes, how many there are and which numbers below the highest are missing.
type authorReport struct {
	By      string
	Count   int
	Highest int
	Missing []int
}

func gaps(notes map[string]note) []authorReport {
	numbers := map[string]map[int]bool{}
	for _, n := range notes {
		if numbers[n.By] == nil {
			numbers[n.By] = map[int]bool{}
		}
		numbers[n.By][n.N] = true
	}
	var out []authorReport
	for by, have := range numbers {
		r := authorReport{By: by, Count: len(have)}
		for n := range have {
			r.Highest = max(r.Highest, n)
		}
		for n := 1; n <= r.Highest; n++ {
			if !have[n] {
				r.Missing = append(r.Missing, n)
			}
		}
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].By < out[j].By })
	return out
}

func (r authorReport) String() string {
	if len(r.Missing) == 0 {
		return fmt.Sprintf("%s: %d notes, 1..%d, no gaps", r.By, r.Count, r.Highest)
	}
	return fmt.Sprintf("%s: %d notes up to %d, MISSING %v", r.By, r.Count, r.Highest, r.Missing)
}

// tap sits under the HTTP client and records every request, so the person watching sees what a round did: how many
// requests, which kind, and what GitHub answered. It never records headers, so the token is not in what it keeps.
type tap struct {
	inner http.RoundTripper
	repo  string
	mu    sync.Mutex
	lines []string
	gets  int
	puts  int
	other int
}

func (t *tap) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := t.inner.RoundTrip(r)
	status := "no answer: " + errString(err)
	if err == nil {
		status = strconv.Itoa(resp.StatusCode)
	}
	path := strings.TrimPrefix(r.URL.Path, "/repos/"+t.repo)
	t.mu.Lock()
	t.lines = append(t.lines, fmt.Sprintf("%-4s %s -> %s", r.Method, path, status))
	switch r.Method {
	case "GET":
		t.gets++
	case "PUT":
		t.puts++
	default:
		t.other++
	}
	t.mu.Unlock()
	return resp, err
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return "network error"
}

func (t *tap) take() (lines []string, gets, puts, other int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	lines, gets, puts, other = t.lines, t.gets, t.puts, t.other
	t.lines, t.gets, t.puts, t.other = nil, 0, 0, 0
	return
}

// node is one device and everything around it.
type node struct {
	label string
	appID string
	dir   string
	app   *notesApp
	dev   *reposync.Device
	tap   *tap
	out   io.Writer
}

func openNode(label, appID, dir, repo string, out io.Writer) (*node, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	storage, err := reposync.OpenFileStorage(filepath.Join(dir, "device.json"))
	if err != nil {
		return nil, err
	}
	n := &node{label: label, appID: appID, dir: dir, app: newNotesApp(), out: out}
	n.tap = &tap{inner: http.DefaultTransport, repo: repo}
	n.dev, err = reposync.OpenDevice(appID, n.app, &http.Client{Transport: n.tap, Timeout: 30 * time.Second}, storage)
	return n, err
}

func (n *node) say(format string, args ...any) { fmt.Fprintf(n.out, format+"\n", args...) }

// start joins from a link if there is one, then connects: with no link and no earlier connection that starts
// sync (makes the secret, R6); with an earlier connection to this repository it carries on with it.
func (n *node) start(repo, token, link string) error {
	if link != "" {
		joined, err := n.dev.JoinFromLink(link, false) // a link for another key is refused, not followed
		if err != nil {
			return err
		}
		if !joined {
			return errors.New("that is not a valid sync link")
		}
	}
	before := len(n.app.byID)
	if err := n.dev.Connect(repo, token); err != nil {
		var e *reposync.Error
		if errors.As(err, &e) && e.Code == "repo-has-data" {
			return errors.New("this repository and project already hold data from another device, which this device cannot read " +
				"without its sync link (R5): start this device with --link, or pick another --app")
		}
		return err
	}
	n.report("connect", before)
	return nil
}

// report prints what the last operation did: the requests, the status, and how the notes changed.
func (n *node) report(what string, notesBefore int) {
	lines, gets, puts, other := n.tap.take()
	for _, l := range lines {
		n.say("    %s", l)
	}
	st := n.dev.Status()
	extra := ""
	if !st.RetryAt.IsZero() {
		extra = fmt.Sprintf(", will try again at %s", st.RetryAt.Format("15:04:05"))
	}
	n.say("%s: %d requests (%d GET, %d PUT, %d other) -> %s/%s%s; notes %d -> %d",
		what, gets+puts+other, gets, puts, other, st.State, st.Code, extra, notesBefore, len(n.app.byID))
}

func (n *node) round() {
	before := len(n.app.byID)
	n.dev.Sync()
	n.report("round", before)
}

func (n *node) add(text string) note {
	i := n.app.nextN(n.label)
	nt := note{ID: fmt.Sprintf("%s-%d", n.label, i), By: n.label, N: i, Text: text, At: time.Now().Format("15:04:05")}
	n.app.byID[nt.ID] = nt
	n.dev.MarkChanged() // after the app's own edit, never after a merge (R8)
	return nt
}

func (n *node) status() {
	s := n.dev.Settings()
	n.say("device   %s (label %s)", n.dev.DeviceID, n.label)
	if s == nil {
		n.say("repo     not connected")
	} else {
		n.say("repo     %s, project %q (the secret and token are not shown)", s.Repo, s.Project)
	}
	st := n.dev.Status()
	line := fmt.Sprintf("status   %s/%s", st.State, st.Code)
	if len(st.Names) > 0 {
		line += fmt.Sprintf(" files %v", st.Names)
	}
	if !st.RetryAt.IsZero() {
		line += fmt.Sprintf(", nothing is sent until %s (in %s)", st.RetryAt.Format("15:04:05"), time.Until(st.RetryAt).Round(time.Second))
	}
	n.say("%s", line)
	if st.Detail != "" {
		n.say("detail   %s", st.Detail)
	}
	if err := n.dev.StorageError(); err != nil {
		n.say("storage  PROBLEM: this device could not save to %s: %v (the data in the repository is safe)", n.dir, err)
	}
	n.say("notes    %d here", len(n.app.byID))
}

func (n *node) list() {
	by := ""
	for _, nt := range n.app.sorted() {
		if nt.By != by {
			by = nt.By
			mark := ""
			if by == n.label {
				mark = " (this device)"
			}
			n.say("%s%s:", by, mark)
		}
		n.say("  %-6s %s  %s", nt.ID, nt.At, nt.Text)
	}
	if len(n.app.byID) == 0 {
		n.say("no notes yet: `add 3`")
	}
}

func (n *node) check() bool {
	reports := gaps(n.app.byID)
	ok := true
	for _, r := range reports {
		n.say("  %s", r)
		ok = ok && len(r.Missing) == 0
	}
	if len(reports) == 0 {
		n.say("  no notes yet")
	}
	return ok
}

// fileView is one device's file in the repository, decrypted with this device's secret.
type fileView struct {
	Name    string
	Outcome reposync.Outcome
	Counter uint64
	Notes   map[string]note
}

func (n *node) transport() *reposync.Transport {
	s := n.dev.Settings()
	return &reposync.Transport{BaseURL: n.dev.BaseURL, Repo: s.Repo, Token: s.Token, Client: n.dev.Client, Clock: n.dev.Clock}
}

// inspect reads every device file in the repository and opens it with this device's secret: what is really there,
// whatever this device has or has not merged.
func (n *node) inspect() ([]fileView, error) {
	s := n.dev.Settings()
	if s == nil {
		return nil, errors.New("not connected")
	}
	t := n.transport()
	dir := "devices"
	if s.Project != "" {
		dir = s.Project + "/devices"
	}
	files, _, _, err := t.List(dir, "")
	if err != nil {
		return nil, err
	}
	var out []fileView
	for _, f := range files {
		id, isFile := strings.CutSuffix(f.Name, ".bin")
		if !isFile || len(id) != 16 {
			continue
		}
		raw, err := t.Read(f)
		if err != nil {
			return nil, err
		}
		outcome, counter, state := reposync.Open(s.Secret, reposync.Context{AppID: n.appID, Project: s.Project, DeviceID: id}, raw)
		v := fileView{Name: f.Name, Outcome: outcome, Counter: counter, Notes: map[string]note{}}
		if outcome == reposync.OK {
			if ws, err := decode(state); err == nil {
				for _, nt := range ws.Notes {
					v.Notes[nt.ID] = nt
				}
			}
		}
		out = append(out, v)
	}
	return out, nil
}

// diagnose compares the repository with this device and says, in plain words, whether sync is working.
func (n *node) diagnose() bool {
	files, err := n.inspect()
	if err != nil {
		n.say("could not read the repository: %v", err)
		return false
	}
	repoNotes, own := map[string]note{}, map[string]note{}
	healthy := true
	for _, f := range files {
		mark := ""
		if f.Name == n.dev.DeviceID+".bin" {
			mark = " (this device)"
			own = f.Notes
		}
		if f.Outcome == reposync.OK {
			n.say("  %s%s: ok, counter %d, %d notes", f.Name, mark, f.Counter, len(f.Notes))
		} else {
			n.say("  %s%s: %s (this device cannot read it)", f.Name, mark, f.Outcome)
			healthy = healthy && f.Outcome == reposync.Newer // a newer-app file is reported, not a fault
		}
		for id, nt := range f.Notes {
			repoNotes[id] = nt
		}
	}
	var notMerged, unpublished []string
	for id := range repoNotes {
		if _, here := n.app.byID[id]; !here {
			notMerged = append(notMerged, id)
		}
	}
	for id := range n.app.byID {
		if _, there := own[id]; !there {
			unpublished = append(unpublished, id)
		}
	}
	sort.Strings(notMerged)
	sort.Strings(unpublished)
	if len(notMerged) > 0 {
		n.say("PROBLEM: in the repository but not merged here: %v (run `sync`; if it stays, the merge or a file is failing: see `status`)", notMerged)
		healthy = false
	}
	if len(unpublished) > 0 {
		n.say("waiting: here but not yet in this device's file: %v (run `sync`)", unpublished)
	}
	for _, r := range gaps(repoNotes) {
		if len(r.Missing) > 0 {
			n.say("PROBLEM in the repository: %s", r)
			healthy = false
		}
	}
	if healthy && len(notMerged) == 0 && len(unpublished) == 0 {
		n.say("ok: this device has everything in the repository, and has published everything it has")
	}
	return healthy
}

func (n *node) help() {
	n.say(`commands:
  add [N | text]  add N demo notes (default 1), or one note with that text; then run sync
  sync            one round now, with every request listed
  status          device id, repository, status code, rate-limit wait, storage problems
  list            the notes here, by device
  check           gap check: each device's notes must run 1..N with none missing
  repo            decrypt every device file in the repository and compare it with this device
  link            print the sync link a second device needs (it holds the key: keep it private)
  auto SECONDS    sync in the background every SECONDS (auto off to stop)
  quit`)
}

func randomHex(bytes int) string {
	b := make([]byte, bytes)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return fmt.Sprintf("%x", b)
}

// testRepoOK refuses anything but a private repository with "test" in its name: this program writes commits.
func testRepoOK(repo, token string) error {
	name := repo[strings.Index(repo, "/")+1:]
	if !strings.Contains(strings.ToLower(name), "test") {
		return fmt.Errorf("%s: the repository name must contain \"test\"; this tool writes commits and is for a test repository", repo)
	}
	t := &reposync.Transport{BaseURL: "https://api.github.com", Repo: repo, Token: token, Client: &http.Client{Timeout: 30 * time.Second}}
	private, err := t.Verify()
	if err != nil {
		return fmt.Errorf("%s: %w", repo, err)
	}
	if !private {
		return fmt.Errorf("%s is public; refusing", repo)
	}
	return nil
}

func main() {
	var (
		repo     = flag.String("repo", os.Getenv("REPO_SYNC_TEST_REPO"), "owner/name of a private test repository (default $REPO_SYNC_TEST_REPO)")
		appID    = flag.String("app", "repo-sync-demo", "app id; every device must use the same one (it names the folder in the repository)")
		label    = flag.String("label", "A", "this device's short name in the notes (A, B, ...)")
		dir      = flag.String("dir", "", "where this device keeps its storage file (default: a folder named by --label under the temp dir)")
		link     = flag.String("link", "", "a sync link from another device, to join it")
		poll     = flag.Int("poll", 0, "sync in the background every N seconds (0: only when you type sync)")
		selftest = flag.Bool("selftest", false, "run two devices in this process, print every check, and exit 1 if one fails")
	)
	flag.Parse()
	token := os.Getenv("REPO_SYNC_TEST_TOKEN")
	if *repo == "" || token == "" {
		fmt.Fprintln(os.Stderr, "set REPO_SYNC_TEST_REPO (or --repo) and REPO_SYNC_TEST_TOKEN (never as an argument)")
		os.Exit(2)
	}
	if err := testRepoOK(*repo, token); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	if *selftest {
		os.Exit(runSelftest(*repo, token))
	}
	if *dir == "" {
		*dir = filepath.Join(os.TempDir(), "repo-sync-demo", *label)
	}
	n, err := openNode(*label, *appID, *dir, *repo, os.Stdout)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	n.say("device %s, label %s, storage %s", n.dev.DeviceID, n.label, n.dir)
	if err := n.start(*repo, token, *link); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if *link == "" && n.dev.Settings() != nil {
		n.say("type `link` to get the link for a second device; `help` for commands")
	}
	interact(n, *poll)
}

// interact reads commands from standard input until it ends, so a script can pipe them in. The device is not safe
// for several goroutines (see Device), so one lock covers every call, the background sync's included.
func interact(n *node, poll int) {
	var lock sync.Mutex
	stop := make(chan struct{})
	startAuto := func(seconds int) {
		close(stop)
		stop = make(chan struct{})
		if seconds <= 0 {
			n.say("auto sync off")
			return
		}
		n.say("auto sync every %d s", seconds)
		go func(stop chan struct{}) {
			tick := time.NewTicker(time.Duration(seconds) * time.Second)
			defer tick.Stop()
			for {
				select {
				case <-stop:
					return
				case <-tick.C:
					lock.Lock()
					fmt.Fprintf(n.out, "\n[%s] ", time.Now().Format("15:04:05"))
					n.round()
					fmt.Fprint(n.out, "> ")
					lock.Unlock()
				}
			}
		}(stop)
	}
	if poll > 0 {
		startAuto(poll)
	}
	scanner := bufio.NewScanner(os.Stdin)
	for fmt.Fprint(n.out, "> "); scanner.Scan(); fmt.Fprint(n.out, "> ") {
		fields := strings.Fields(scanner.Text())
		if len(fields) == 0 {
			continue
		}
		rest := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(scanner.Text()), fields[0]))
		lock.Lock()
		quit := false
		switch fields[0] {
		case "help", "?":
			n.help()
		case "add":
			// "add" is one note, "add 3" is three, "add some words" is one note with those words.
			count, err := strconv.Atoi(rest)
			if rest == "" {
				count, err = 1, nil
			}
			if err != nil {
				n.say("added %s", n.add(rest).ID)
			}
			for i := 0; err == nil && i < count; i++ {
				n.say("added %s", n.add("demo note "+time.Now().Format("15:04:05")).ID)
			}
			n.say("(not published yet: `sync`)")
		case "sync":
			n.round()
		case "status":
			n.status()
		case "list":
			n.list()
		case "check":
			if n.check() {
				n.say("ok")
			} else {
				n.say("PROBLEM: a gap means a note from another device never arrived")
			}
		case "repo":
			n.diagnose()
		case "link":
			if n.dev.Settings() == nil {
				n.say("not connected")
			} else {
				n.say("%s", n.dev.SyncLink("https://example.org/"))
				n.say("(the part after # is the key: keep it private. Use: --link '<that>')")
			}
		case "auto":
			if rest == "off" {
				startAuto(0)
			} else if s, err := strconv.Atoi(rest); err == nil {
				startAuto(s)
			} else {
				n.say("auto SECONDS, or auto off")
			}
		case "quit", "exit":
			quit = true
		default:
			n.say("unknown command %q: `help`", fields[0])
		}
		lock.Unlock()
		if quit {
			break
		}
	}
	close(stop)
}
