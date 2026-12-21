// Package reposync is a second implementation of local-first-repo-sync's wire format and round rules, in Go,
// from SPEC.md alone. It proves the spec can be implemented without reading the JavaScript, and its tests run
// the same vectors and scenarios. It is a reference, not a published library: an app copies what it needs.
//
// It uses only the standard library. It is not independently security-reviewed (AGENTS.md).
package reposync

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"errors"
)

// The labels and sizes of SPEC.md §4 and §5. They are the format: changing one is a new format version.
const (
	hkdfSalt        = "local-first-repo-sync/v2"
	keyLabel        = "local-first-repo-sync/v2/aes-256-gcm"
	keyCheckLabel   = "local-first-repo-sync/v2/key-check"
	formatVersion   = 2
	keyCheckBytes   = 4
	ivBytes         = 12
	tagBytes        = 16
	counterBytes    = 8
	MinFileBytes    = 1 + keyCheckBytes + ivBytes + counterBytes + tagBytes // an empty state: 41
	maxSafeCounter  = 1<<53 - 1                                             // every language holds it exactly
	sizeOfFieldHead = 4
)

// Outcome is what reading one file gave (SPEC.md §5, Reading a file).
type Outcome string

const (
	OK        Outcome = "ok"
	Malformed Outcome = "malformed"
	Newer     Outcome = "newer"
	WrongKey  Outcome = "wrong-key"
	Damaged   Outcome = "damaged"
)

// Context is what a file is bound to: the same file moved to another app, project or device name must not open.
type Context struct {
	AppID    string
	Project  string
	DeviceID string
}

// field is a 4-byte big-endian length followed by the UTF-8 bytes. The length keeps ("ab","c") and ("a","bc") apart.
func field(s string) []byte {
	out := make([]byte, sizeOfFieldHead, sizeOfFieldHead+len(s))
	binary.BigEndian.PutUint32(out, uint32(len(s)))
	return append(out, s...)
}

func info(label string, c Context) string {
	b := append([]byte(label), 0)
	b = append(b, field(c.AppID)...)
	return string(append(b, field(c.Project)...))
}

// The secret is used as its UTF-8 text, not decoded from base64, so no implementation has to agree on padding (§4).
func deriveKey(secret string, c Context) ([]byte, error) {
	return hkdf.Key(sha256.New, []byte(secret), []byte(hkdfSalt), info(keyLabel, c), 32)
}

func deriveKeyCheck(secret string, c Context) ([]byte, error) {
	return hkdf.Key(sha256.New, []byte(secret), []byte(hkdfSalt), info(keyCheckLabel, c), keyCheckBytes)
}

func additionalData(c Context, keyCheck []byte) []byte {
	b := append([]byte{formatVersion}, keyCheck...)
	b = append(b, field(c.AppID)...)
	b = append(b, field(c.Project)...)
	return append(b, field(c.DeviceID)...)
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// Seal builds a file: version, key check, IV, then the encrypted counter and state (§5). The caller supplies the
// IV so the vectors can fix it; a real write must pass fresh random bytes (R14), which Device does.
func Seal(secret string, c Context, counter uint64, state, iv []byte) ([]byte, error) {
	if counter > maxSafeCounter {
		return nil, errors.New("counter above 2^53 - 1")
	}
	if len(iv) != ivBytes {
		return nil, errors.New("iv must be 12 bytes")
	}
	key, err := deriveKey(secret, c)
	if err != nil {
		return nil, err
	}
	keyCheck, err := deriveKeyCheck(secret, c)
	if err != nil {
		return nil, err
	}
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	payload := binary.BigEndian.AppendUint64(nil, counter)
	payload = append(payload, state...)
	file := append([]byte{formatVersion}, keyCheck...)
	file = append(file, iv...)
	return gcm.Seal(file, iv, payload, additionalData(c, keyCheck)), nil
}

// Open reads a file. The state and counter are only meaningful when the outcome is OK.
func Open(secret string, c Context, file []byte) (Outcome, uint64, []byte) {
	// Branch on the version byte first: a reader cannot authenticate before it knows the layout.
	if len(file) == 0 || file[0] < formatVersion {
		return Malformed, 0, nil
	}
	if file[0] > formatVersion {
		return Newer, 0, nil
	}
	if len(file) < MinFileBytes {
		return Malformed, 0, nil
	}
	keyCheck, err := deriveKeyCheck(secret, c)
	if err != nil || string(file[1:1+keyCheckBytes]) != string(keyCheck) {
		return WrongKey, 0, nil
	}
	key, err := deriveKey(secret, c)
	if err != nil {
		return Damaged, 0, nil
	}
	gcm, err := newGCM(key)
	if err != nil {
		return Damaged, 0, nil
	}
	iv := file[1+keyCheckBytes : 1+keyCheckBytes+ivBytes]
	payload, err := gcm.Open(nil, iv, file[1+keyCheckBytes+ivBytes:], additionalData(c, keyCheck))
	if err != nil {
		return Damaged, 0, nil
	}
	counter := binary.BigEndian.Uint64(payload[:counterBytes])
	if counter > maxSafeCounter {
		return Malformed, 0, nil
	}
	return OK, counter, payload[counterBytes:]
}
