package reposync

import (
	"regexp"
	"strings"
)

// The name rules of SPEC.md §2 and §3.
var (
	appIDRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
	secretRe   = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
	deviceIDRe = regexp.MustCompile(`^[0-9a-f]{16}$`)
	snapshotRe = regexp.MustCompile(`^[0-9a-f]{16}\.bin$`)
	repoRe     = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	partRe     = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)
	dotsRe     = regexp.MustCompile(`^\.+$`)
)

func validSecret(s string) bool { return secretRe.MatchString(s) }
func validRepo(s string) bool   { return repoRe.MatchString(s) }

func validProject(p string) bool {
	if p == "" {
		return true
	}
	if len(p) > 100 {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if !partRe.MatchString(part) || dotsRe.MatchString(part) {
			return false
		}
	}
	return true
}

// devicesDir is the folder that holds a project's snapshots (§2).
func devicesDir(project string) string {
	if project == "" {
		return "devices"
	}
	return project + "/devices"
}
