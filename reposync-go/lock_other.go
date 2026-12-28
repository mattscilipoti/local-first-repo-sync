//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly || windows)

package reposync

import "io"

// lockFile locks nothing on platforms with no lock in the standard library that this module uses.
func lockFile(string) (io.Closer, error) { return io.NopCloser(nil), nil }
