package perf

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"unicode/utf16"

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
	jsSpaceRe = regexp.MustCompile(`[\t\n\x0B\f\r \x{00A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]+`)
)

func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', 0x0B, '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
			return true
		}
		return r >= 0x2000 && r <= 0x200A
	})
}

// SanitizeError is a short, safe error summary (<= 120 UTF-16 chars, no '<', secrets and home paths redacted),
// or "" for empty input (JS null). Raw HTML bodies collapse to "HTML error page (status N)". status may be nil.
func SanitizeError(text string, status *int) string {
	t := jsTrim(text)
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
	s = jsTrim(s)
	if s == "" {
		return ""
	}
	u := utf16.Encode([]rune(s))
	if len(u) <= maxErrChars {
		return s
	}
	cut := maxErrChars - 1
	if u[cut-1] >= 0xD800 && u[cut-1] <= 0xDBFF {
		cut-- // never end on half of a surrogate pair
	}
	return string(utf16.Decode(u[:cut])) + "…"
}
