package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	reposync "github.com/mattscilipoti/local-first-repo-sync/reference/go"
)

// checker prints one line per check, so a person sees exactly what held and what did not.
type checker struct {
	passed, failed int
}

func (c *checker) check(ok bool, what string, detail ...any) {
	if ok {
		c.passed++
		fmt.Printf("  ok    %s\n", what)
		return
	}
	c.failed++
	fmt.Printf("  FAIL  %s", what)
	if len(detail) > 0 {
		fmt.Printf(" (%s)", fmt.Sprint(detail...))
	}
	fmt.Println()
}

// runSelftest drives two devices through the cases that matter, against the real repository. Its folder is
// repo-sync-it-go-<seconds>-<random> at the repository root, the name scripts/clean-test-repo.mjs removes.
func runSelftest(repo, token string) int {
	appID := fmt.Sprintf("repo-sync-it-go-%d-%s", time.Now().Unix(), randomHex(2))
	root, err := os.MkdirTemp("", "repo-sync-demo-selftest-")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(root)
	quiet := io.Discard // each step prints its own checks; `repo`/`sync` output is for the interactive tool
	open := func(label, sub string) *node {
		n, err := openNode(label, appID, filepath.Join(root, sub), repo, quiet)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return n
	}
	c := &checker{}
	fmt.Printf("self test of %s, app %s\n", repo, appID)

	fmt.Println("device A starts sync")
	a := open("A", "a")
	if err := a.start(repo, token, ""); err != nil {
		c.check(false, "A connects", err)
		return 1
	}
	c.check(a.dev.Status().Code == "ok", "A is ok after connecting", a.dev.Status())
	a.add("first")
	a.add("second")
	a.add("third")
	a.tap.take()
	a.dev.Sync()
	_, _, puts, _ := a.tap.take()
	c.check(puts == 1, "A's 3 notes are published with one write", puts, " writes")

	fmt.Println("a device without the link must not take the folder (R5)")
	stranger := open("S", "stranger")
	err = stranger.start(repo, token, "")
	c.check(err != nil, "a third device connecting without a link is refused", err)

	fmt.Println("device B joins with A's link")
	link := a.dev.SyncLink("https://example.org/")
	b := open("B", "b")
	c.check(b.start(repo, token, link) == nil, "B joins and connects")
	c.check(len(b.app.byID) == 3, "B received A's 3 notes", len(b.app.byID), " notes")
	b.add("from B 1")
	b.add("from B 2")
	b.dev.Sync()
	_, _, puts, _ = b.tap.take()
	c.check(puts == 1, "B publishes its 2 notes with one write", puts, " writes")
	a.dev.Sync()
	a.tap.take()
	c.check(len(a.app.byID) == 5, "A received B's 2 notes", len(a.app.byID), " notes")

	fmt.Println("an idle round writes nothing (R8)")
	a.dev.Sync()
	_, _, puts, _ = a.tap.take()
	c.check(puts == 0, "an idle round sends no write", puts, " writes")

	fmt.Println("A restarts from its storage file")
	before := counterOf(a)
	a2 := open("A", "a")
	a2.dev.Sync()
	a2.tap.take()
	c.check(a2.dev.Status().Code == "ok", "the restarted A syncs without connecting again", a2.dev.Status())
	c.check(a2.dev.DeviceID == a.dev.DeviceID, "it keeps its device id")
	c.check(len(a2.app.byID) == 5, "it gets all 5 notes back from the repository", len(a2.app.byID), " notes")
	a2.add("after restart")
	a2.dev.Sync()
	a2.tap.take()
	c.check(counterOf(a2) > before, "its next write carries a higher counter (R11)", before, " then ", counterOf(a2))
	b.dev.Sync()
	b.tap.take()
	c.check(len(b.app.byID) == 6, "B receives the note written after the restart", len(b.app.byID), " notes")

	fmt.Println("the repository itself")
	for _, who := range []*node{a2, b} {
		reports := gaps(who.app.byID)
		gapFree := true
		for _, r := range reports {
			gapFree = gapFree && len(r.Missing) == 0
		}
		c.check(gapFree, who.label+": every device's notes run 1..N with no gap")
	}
	files, err := b.inspect()
	c.check(err == nil && len(files) == 2, "two device files are in the repository", err, len(files), " files")
	allOK := true
	for _, f := range files {
		allOK = allOK && f.Outcome == reposync.OK
	}
	c.check(allOK, "both files decrypt with the shared secret")

	fmt.Printf("\n%d checks passed, %d failed.\n", c.passed, c.failed)
	fmt.Println("Remove the folder this left in the test repository with: npm run clean:test-repo -- --yes --all")
	if c.failed > 0 {
		return 1
	}
	return 0
}

// counterOf is the counter in this device's own file in the repository.
func counterOf(n *node) uint64 {
	files, err := n.inspect()
	if err != nil {
		return 0
	}
	for _, f := range files {
		if f.Name == n.dev.DeviceID+".bin" {
			return f.Counter
		}
	}
	return 0
}
