//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package reposync

import (
	"errors"
	"io"
	"os"
	"syscall"
)

// lockFile takes an exclusive lock on the file, without waiting. Closing releases it, and so does the process
// ending, so a crash leaves no stale lock. The file itself stays: deleting a lock file lets two processes each
// lock a different file of the same name.
func lockFile(path string) (io.Closer, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrStorageInUse
		}
		return nil, err
	}
	return f, nil
}
