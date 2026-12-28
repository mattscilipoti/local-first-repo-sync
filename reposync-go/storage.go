package reposync

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// Storage is where a device keeps what must survive a restart: its connection (repository, project, secret,
// token), its device id, the highest counters it has seen (SPEC.md §2, R11, R12) and whether it has changes to publish. It is a small string
// store, the same shape as the browser's localStorage that the JavaScript package uses, so the keys and values
// below are the same in both.
//
// Get cannot fail: an implementation loads when it is opened, and reports a damaged store there, so a device
// never mistakes "unreadable" for "empty" and writes over it. Set and Remove report a failure to save; the
// Device keeps the latest one (StorageError) rather than stopping a sync round, because a failed save loses
// only what a restart would have remembered, never the data in the repository.
type Storage interface {
	Get(key string) (value string, ok bool)
	Set(key, value string) error
	Remove(key string) error
}

// Storage keys, namespaced by appId so two apps in one store never share settings. They are the JavaScript
// package's keys, and are stored on devices: do not rename them.
func connectionKey(appID string) string      { return appID + ":sync-connection" } // holds the secret and the token
func deviceIDKey(appID string) string        { return appID + ":device-id" }
func highestCountersKey(appID string) string { return appID + ":highest-counters" }
func unpublishedChangesKey(appID string) string {
	return appID + ":unpublished-changes"
}

// MemoryStorage keeps everything in memory: for tests, and for an app that does not want to remember anything.
type MemoryStorage struct{ values map[string]string }

func NewMemoryStorage() *MemoryStorage { return &MemoryStorage{values: map[string]string{}} }

func (m *MemoryStorage) Get(key string) (string, bool) { v, ok := m.values[key]; return v, ok }
func (m *MemoryStorage) Set(key, value string) error   { m.values[key] = value; return nil }
func (m *MemoryStorage) Remove(key string) error       { delete(m.values, key); return nil }

// FileStorage keeps the store in one JSON file (an object of string to string). The file holds the sync secret
// and the token, so it is created readable by its owner only (0600, in a 0700 folder), and an app must keep it
// out of backups it does not trust, version control and logs.
//
// Each save writes a temporary file and renames it over the real one, then syncs the folder, so a crash leaves the
// old file or the new one, never half of one, and a save that returned is not undone by a power cut.
//
// One opener at a time may write: it holds the whole file in memory and rewrites all of it, so two would undo each
// other's changes (a disconnect, say, would be reversed by the other's next save). OpenFileStorage takes a lock on
// "<path>.lock" and Close releases it; the lock also ends with the process. The lock is on a second file because
// each save replaces the storage file itself. It is taken on Linux (Android too), macOS (iOS too), the BSDs and
// Windows; elsewhere nothing is locked. The Windows lock is untested.
type FileStorage struct {
	path     string
	values   map[string]string
	lock     io.Closer // nil when read-only or closed
	readOnly bool
}

// ErrStorageInUse: another opener, in this process or another, holds the storage file.
var ErrStorageInUse = errors.New("the storage file is in use by another process")

// ErrStorageNotWritable: the storage was opened read-only, or has been closed.
var ErrStorageNotWritable = errors.New("the storage file is not open for writing")

// OpenFileStorage locks and loads the file, or starts empty if it does not exist yet. A file that exists but cannot be read
// or parsed is an error, not an empty store: carrying on would overwrite the device's secret and counters.
func OpenFileStorage(path string) (*FileStorage, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	lock, err := lockFile(path + ".lock") // before reading, so what is read cannot be changed under us
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	s, err := readFileStorage(path)
	if err != nil {
		lock.Close()
		return nil, err
	}
	s.lock = lock
	return s, nil
}

// OpenFileStorageReadOnly loads the file without the lock, for a command that only looks (a status line) while
// another process has it open. It is a copy taken now; Set and Remove fail. OpenDevice needs a stored device id
// here, since it cannot save a new one.
func OpenFileStorageReadOnly(path string) (*FileStorage, error) {
	s, err := readFileStorage(path)
	if err != nil {
		return nil, err
	}
	s.readOnly = true
	return s, nil
}

// Close releases the lock. Set and Remove fail afterwards.
func (s *FileStorage) Close() error {
	s.readOnly = true
	if s.lock == nil {
		return nil
	}
	err := s.lock.Close()
	s.lock = nil
	return err
}

func readFileStorage(path string) (*FileStorage, error) {
	s := &FileStorage{path: path, values: map[string]string{}}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &s.values); err != nil || s.values == nil {
		return nil, fmt.Errorf("%s is not a storage file (a JSON object of strings); move it away to start afresh", path)
	}
	return s, nil
}

func (s *FileStorage) Get(key string) (string, bool) { v, ok := s.values[key]; return v, ok }

func (s *FileStorage) Set(key, value string) error {
	if s.readOnly {
		return ErrStorageNotWritable
	}
	s.values[key] = value
	return s.save()
}

func (s *FileStorage) Remove(key string) error {
	if s.readOnly {
		return ErrStorageNotWritable
	}
	delete(s.values, key)
	return s.save()
}

func (s *FileStorage) save() error {
	raw, err := json.MarshalIndent(s.values, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), filepath.Base(s.path)+".tmp-*") // created 0600
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // a no-op once the rename has moved it
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil { // on disk before it replaces the old copy
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), s.path); err != nil {
		return err
	}
	return syncFolder(filepath.Dir(s.path))
}

// syncFolder makes the rename itself durable. Syncing the file makes its bytes safe, but until the folder is synced
// a power cut can bring the old file back, and with it older highest counters: a device that forgot a counter
// accepts an older snapshot without reporting a rollback (R12). Best effort: a platform or filesystem that cannot
// sync a folder (Windows cannot even open one) has still done the rename, so that is not an error.
func syncFolder(path string) error {
	folder, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer folder.Close()
	_ = folder.Sync()
	return nil
}
