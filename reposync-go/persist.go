package reposync

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sort"
	"strings"
)

// OpenDevice makes a device that remembers across restarts. Its device id is kept for life (SPEC.md §2), so a
// returning device replaces its own file instead of leaving a stray one. It also restores the connection and the
// highest counters it had seen, so after a restart it still syncs, and still notices a file put back (R12).
//
// NewDevice is the same device without storage: nothing survives a restart, and the caller chooses the id.
func OpenDevice(appID string, app App, client *http.Client, storage Storage) (*Device, error) {
	id, ok := storage.Get(deviceIDKey(appID))
	if !ok || !deviceIDRe.MatchString(id) {
		b := make([]byte, 8)
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
		id = hex.EncodeToString(b)
		if err := storage.Set(deviceIDKey(appID), id); err != nil {
			return nil, err // a device that cannot keep its id would leave a stray file at every start
		}
	}
	d := NewDevice(appID, id, app, client)
	d.storage = storage
	d.loadConnection()
	d.loadCounters()
	saved, _ := storage.Get(unpublishedChangesKey(appID))
	d.dirty = saved == "true"
	return d, nil
}

// StorageError is the latest failure to save, or nil. A failed save never stops a round: the data in the
// repository is safe, and what is lost is only what a restart would have remembered. An app should tell the user.
func (d *Device) StorageError() error { return d.storageErr }

func (d *Device) remember(err error) {
	if d.storage != nil && err != nil {
		d.storageErr = err
	}
}

// Disconnect forgets the repository, secret and token on this device. The device id, the counters and the mark of
// unpublished changes stay, so joining again does not leave a stray file, a replayed file is still noticed and no
// edit is forgotten. The app's own data is untouched.
func (d *Device) Disconnect() {
	d.resetState()
	d.settings = nil
	if d.storage != nil {
		d.remember(d.storage.Remove(connectionKey(d.AppID)))
	}
}

// setDirty records whether there are changes not yet written, and saves it when it changes: the key is present
// ("true") while there are, and absent otherwise.
func (d *Device) setDirty(dirty bool) {
	if d.dirty == dirty {
		return
	}
	d.dirty = dirty
	if d.storage == nil {
		return
	}
	if dirty {
		d.remember(d.storage.Set(unpublishedChangesKey(d.AppID), "true"))
	} else {
		d.remember(d.storage.Remove(unpublishedChangesKey(d.AppID)))
	}
}

// savedConnection is the stored form of Settings: the JavaScript package's, so a store means the same in both.
type savedConnection struct {
	Repo               string  `json:"repo"`
	Project            string  `json:"project"`
	Secret             string  `json:"secret"`
	Token              *string `json:"token"`
	NewSecretUnwritten bool    `json:"newSecretUnwritten"`
}

func (d *Device) saveConnection() {
	if d.storage == nil || d.settings == nil {
		return
	}
	s := savedConnection{Repo: d.settings.Repo, Project: d.settings.Project, Secret: d.settings.Secret, NewSecretUnwritten: d.settings.NewSecretUnwritten}
	if d.settings.Token != "" {
		s.Token = &d.settings.Token
	}
	raw, _ := json.Marshal(s)
	d.remember(d.storage.Set(connectionKey(d.AppID), string(raw)))
}

// loadConnection restores the settings. Anything that does not validate is treated as "not set up", as the
// JavaScript package does, rather than half-trusted.
func (d *Device) loadConnection() {
	raw, ok := d.storage.Get(connectionKey(d.AppID))
	if !ok {
		return
	}
	var s savedConnection
	if json.Unmarshal([]byte(raw), &s) != nil || !validRepo(s.Repo) || !validSecret(s.Secret) || !validProject(s.Project) {
		return
	}
	d.settings = &Settings{Repo: s.Repo, Project: s.Project, Secret: s.Secret, NewSecretUnwritten: s.NewSecretUnwritten}
	if s.Token != nil {
		d.settings.Token = *s.Token
	}
}

// savedCounters is the stored form of the highest counters, kept per (repository, project) as the JavaScript
// package does: a counter from another dataset means nothing here, and moving to another repository and back must
// not forget the first one's counters.
type savedCounters struct {
	Datasets []savedDataset `json:"datasets"`
}

type savedDataset struct {
	Repo    string            `json:"repo"`
	Project string            `json:"project"`
	Highest map[string]uint64 `json:"highest"`
}

func (d *Device) saveCounters() {
	if d.storage == nil {
		return
	}
	byDataset := map[[2]string]map[string]uint64{}
	for key, counter := range d.highest {
		parts := strings.SplitN(key, "\x00", 3) // repo, project, device (see highestKey)
		id := [2]string{parts[0], parts[1]}
		if byDataset[id] == nil {
			byDataset[id] = map[string]uint64{}
		}
		byDataset[id][parts[2]] = counter
	}
	var out savedCounters
	for id, highest := range byDataset {
		out.Datasets = append(out.Datasets, savedDataset{Repo: id[0], Project: id[1], Highest: highest})
	}
	sort.Slice(out.Datasets, func(i, j int) bool { // the same counters always give the same text
		a, b := out.Datasets[i], out.Datasets[j]
		return a.Repo+"\x00"+a.Project < b.Repo+"\x00"+b.Project
	})
	raw, _ := json.Marshal(out)
	d.remember(d.storage.Set(highestCountersKey(d.AppID), string(raw)))
}

// loadCounters restores the counters. Unreadable counters mean starting again, which can only miss a rollback,
// never invent one (SPEC.md §5, Limit).
func (d *Device) loadCounters() {
	raw, ok := d.storage.Get(highestCountersKey(d.AppID))
	if !ok {
		return
	}
	var saved savedCounters
	if json.Unmarshal([]byte(raw), &saved) != nil {
		return
	}
	for _, ds := range saved.Datasets {
		for device, counter := range ds.Highest {
			if counter > maxSafeCounter {
				continue
			}
			d.highest[ds.Repo+"\x00"+ds.Project+"\x00"+device] = counter
		}
	}
}
