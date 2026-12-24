package perf

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"

	"kulis/internal/jsx"
	"kulis/internal/redact"
)

var (
	redactorOnce sync.Once
	redactor     *redact.Redactor
)

// getRedactor is the lazily created redactor built from the process environment, like the perf package.
func getRedactor() *redact.Redactor {
	redactorOnce.Do(func() {
		home := os.Getenv("HOME")
		if home == "" {
			home = os.Getenv("USERPROFILE")
		}
		user := os.Getenv("USER")
		if user == "" {
			user = os.Getenv("USERNAME")
		}
		redactor = redact.New(home, user, false)
	})
	return redactor
}

var (
	htmlRe    = regexp.MustCompile(`(?i)<html|<!doctype`)
	tagRe     = regexp.MustCompile(`<[^<>]*>`)
	angleRe   = regexp.MustCompile(`[<>]`)
	jsSpaceRe = regexp.MustCompile(`[` + jsx.SpaceClass + `]+`)
)

// SanitizeError is a short, safe error summary (<= 120 UTF-16 chars, no '<', secrets and home paths redacted),
// or "" for empty input (JS null). Raw HTML bodies collapse to "HTML error page (status N)". status may be nil.
func SanitizeError(text string, status *int) string {
	t := jsx.Trim(text)
	if t == "" {
		return ""
	}
	if strings.HasPrefix(t, "<") || htmlRe.MatchString(t) {
		if status != nil {
			return fmt.Sprintf("HTML error page (status %d)", *status)
		}
		return "HTML error page"
	}
	s := getRedactor().StrN(t, 10000)
	s = tagRe.ReplaceAllLiteralString(s, " ")
	s = angleRe.ReplaceAllLiteralString(s, " ")
	s = jsSpaceRe.ReplaceAllLiteralString(s, " ")
	s = jsx.Trim(s)
	return jsx.Ellipsis(s, maxErrChars)
}
