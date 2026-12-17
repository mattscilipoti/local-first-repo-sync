package reposync

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

// The vectors are the authority (SPEC.md): this reproduces every positive one byte for byte and gives the
// stated outcome for every negative one. Nothing here reads the JavaScript.

type vectors struct {
	Secret   string `json:"secret"`
	Positive []struct {
		Name            string `json:"name"`
		AppID           string `json:"appId"`
		Project         string `json:"project"`
		DeviceID        string `json:"deviceId"`
		Counter         uint64 `json:"counter"`
		IVHex           string `json:"ivHex"`
		PlaintextHex    string `json:"plaintextHex"`
		PayloadHex      string `json:"payloadHex"`
		KeyHex          string `json:"keyHex"`
		KeyInfoHex      string `json:"keyInfoHex"`
		KeyCheckInfoHex string `json:"keyCheckInfoHex"`
		KeyCheckHex     string `json:"keyCheckHex"`
		AADHex          string `json:"additionalDataHex"`
		FileHex         string `json:"fileHex"`
		BlobSHA         string `json:"blobSha"`
		GitHubContent   string `json:"githubContent"`
		Path            string `json:"path"`
	} `json:"positive"`
	Negative []struct {
		Name     string `json:"name"`
		Secret   string `json:"secret"`
		AppID    string `json:"appId"`
		Project  string `json:"project"`
		DeviceID string `json:"deviceId"`
		FileHex  string `json:"fileHex"`
		Expect   string `json:"expect"`
	} `json:"negative"`
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../../test-vectors/v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestPositiveVectors(t *testing.T) {
	v := loadVectors(t)
	for _, p := range v.Positive {
		t.Run(p.Name, func(t *testing.T) {
			c := Context{AppID: p.AppID, Project: p.Project, DeviceID: p.DeviceID}
			eq := func(what string, got []byte, want string) {
				t.Helper()
				if hex.EncodeToString(got) != want {
					t.Errorf("%s:\n got  %x\n want %s", what, got, want)
				}
			}
			eq("key info", []byte(info(keyLabel, c)), p.KeyInfoHex)
			eq("key check info", []byte(info(keyCheckLabel, c)), p.KeyCheckInfoHex)
			key, _ := deriveKey(v.Secret, c)
			eq("key", key, p.KeyHex)
			check, _ := deriveKeyCheck(v.Secret, c)
			eq("key check", check, p.KeyCheckHex)
			eq("additional data", additionalData(c, check), p.AADHex)

			state := unhex(t, p.PlaintextHex)
			file, err := Seal(v.Secret, c, p.Counter, state, unhex(t, p.IVHex))
			if err != nil {
				t.Fatal(err)
			}
			eq("file", file, p.FileHex)

			outcome, counter, got := Open(v.Secret, c, unhex(t, p.FileHex))
			if outcome != OK || counter != p.Counter || !bytes.Equal(got, state) {
				t.Errorf("open: %s counter %d", outcome, counter)
			}
			// Payload is the counter then the state; the file's last bytes are that, encrypted, plus the tag.
			if len(file) != 1+keyCheckBytes+ivBytes+len(p.PayloadHex)/2+tagBytes {
				t.Errorf("file length %d does not fit payload %s", len(file), p.PayloadHex)
			}

			// SPEC.md §6 Download: GitHub's wrapped base64 decodes to the file, and git's blob id matches.
			decoded, err := decodeContent(p.GitHubContent)
			if err != nil {
				t.Fatal(err)
			}
			eq("decoded github content", decoded, p.FileHex)
			if gitBlobSHA(file) != p.BlobSHA {
				t.Errorf("blob sha %s, want %s", gitBlobSHA(file), p.BlobSHA)
			}
		})
	}
}

func TestNegativeVectors(t *testing.T) {
	v := loadVectors(t)
	for _, n := range v.Negative {
		t.Run(n.Name, func(t *testing.T) {
			outcome, _, state := Open(n.Secret, Context{AppID: n.AppID, Project: n.Project, DeviceID: n.DeviceID}, unhex(t, n.FileHex))
			if string(outcome) != n.Expect {
				t.Errorf("outcome %s, want %s", outcome, n.Expect)
			}
			if state != nil {
				t.Error("a file that does not open must give no state")
			}
		})
	}
}

func TestMinimumFileIsAnEmptyState(t *testing.T) {
	if MinFileBytes != 41 {
		t.Fatalf("MinFileBytes %d, want 41", MinFileBytes)
	}
}

func TestCounterAboveTheSafeLimitIsRefused(t *testing.T) {
	c := Context{AppID: "triplog", Project: "triplog", DeviceID: "0123456789abcdef"}
	if _, err := Seal("AAECAwQFBgcICQoLDA0ODw", c, maxSafeCounter+1, nil, make([]byte, ivBytes)); err == nil {
		t.Error("sealed a counter above 2^53 - 1")
	}
}
