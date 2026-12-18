package reposync

import (
	"encoding/json"
	"sort"
)

// ToySet is the toy app of test-scenarios/README.md: its state is a set of strings, merged by union. Its bytes
// are sorted JSON, which is only this runner's choice: the format never looks inside the state.
type ToySet struct{ items map[string]bool }

func NewToySet(items ...string) *ToySet {
	t := &ToySet{items: map[string]bool{}}
	for _, i := range items {
		t.items[i] = true
	}
	return t
}

func (t *ToySet) Add(item string) { t.items[item] = true }

// Items returns the set, sorted.
func (t *ToySet) Items() []string {
	out := make([]string, 0, len(t.items))
	for i := range t.items {
		out = append(out, i)
	}
	sort.Strings(out)
	return out
}

func (t *ToySet) Encode() []byte {
	b, _ := json.Marshal(t.Items())
	return b
}

func (t *ToySet) Merge(state []byte) error {
	var other []string
	if err := json.Unmarshal(state, &other); err != nil {
		return err
	}
	// The toy app's one rule about versions (test-scenarios/README.md): a state containing "@newer" is one this
	// version cannot read. Decline it before changing anything.
	for _, i := range other {
		if i == "@newer" {
			return ErrStateFromNewerApp
		}
	}
	for _, i := range other {
		t.items[i] = true
	}
	return nil
}
