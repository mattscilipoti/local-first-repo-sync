package main

import (
	"errors"
	"reflect"
	"testing"

	reposync "github.com/mattscilipoti/local-first-repo-sync/reposync-go"
)

func appWith(ids ...note) *notesApp {
	a := newNotesApp()
	for _, n := range ids {
		a.byID[n.ID] = n
	}
	return a
}

func TestMergeIsAUnionThatCanRunTwiceAndInAnyOrder(t *testing.T) {
	x := appWith(note{ID: "A-1", By: "A", N: 1}, note{ID: "A-2", By: "A", N: 2})
	y := appWith(note{ID: "B-1", By: "B", N: 1})
	one, two := newNotesApp(), newNotesApp()
	for _, s := range [][]byte{enc(t, x), enc(t, y), enc(t, x)} {
		if err := one.Merge(s); err != nil {
			t.Fatal(err)
		}
	}
	for _, s := range [][]byte{enc(t, y), enc(t, x)} {
		if err := two.Merge(s); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(enc(t, one), enc(t, two)) {
		t.Errorf("order or repetition changed the result:\n%s\n%s", enc(t, one), enc(t, two))
	}
}

// A state from a newer version of the app is declined with ErrStateFromNewerApp, and changes nothing (SPEC.md §5).
func TestANewerSchemaIsDeclinedAndChangesNothing(t *testing.T) {
	a := appWith(note{ID: "A-1", By: "A", N: 1})
	before := string(enc(t, a))
	err := a.Merge([]byte(`{"schema":"repo-sync-demo/2","notes":[{"id":"B-1","by":"B","n":1}]}`))
	if !errors.Is(err, reposync.ErrStateFromNewerApp) {
		t.Fatalf("got %v, want ErrStateFromNewerApp", err)
	}
	if string(enc(t, a)) != before {
		t.Error("a declined state changed the notes")
	}
	if err := a.Merge([]byte(`{"schema":"other-app/1"}`)); err == nil || errors.Is(err, reposync.ErrStateFromNewerApp) {
		t.Errorf("another app's state is an ordinary error, got %v", err)
	}
}

func TestGapsFindsMissingNumbersPerDevice(t *testing.T) {
	notes := appWith(
		note{ID: "A-1", By: "A", N: 1}, note{ID: "A-3", By: "A", N: 3},
		note{ID: "B-1", By: "B", N: 1}, note{ID: "B-2", By: "B", N: 2},
	).byID
	got := gaps(notes)
	if len(got) != 2 || !reflect.DeepEqual(got[0].Missing, []int{2}) || len(got[1].Missing) != 0 {
		t.Errorf("gaps = %+v", got)
	}
}

func TestNextNCarriesOnFromTheHighestOwnNote(t *testing.T) {
	a := appWith(note{ID: "A-1", By: "A", N: 1}, note{ID: "A-4", By: "A", N: 4}, note{ID: "B-9", By: "B", N: 9})
	if got := a.nextN("A"); got != 5 {
		t.Errorf("nextN(A) = %d, want 5", got)
	}
	if got := a.nextN("C"); got != 1 {
		t.Errorf("nextN(C) = %d, want 1", got)
	}
}

// enc is the app's state; the demo's app cannot fail to encode.
func enc(t *testing.T, a *notesApp) []byte {
	t.Helper()
	b, err := a.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return b
}
