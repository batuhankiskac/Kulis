// Package jsx holds small helpers that reproduce JavaScript semantics the original JS implementation relies on:
// string lengths and slices in UTF-16 code units, and JS-flavoured regular expressions (lookbehind/lookahead,
// which Go's RE2 lacks) through github.com/dlclark/regexp2 in ECMAScript mode.
//
// Dependency note: regexp2 is the only regex engine for Go with lookaround support; the redactor and the spawn
// detector are defined by JS regexes that use lookarounds, and rewriting them by hand would drift from the
// reference behaviour that the tests pin down.
package jsx

import (
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/dlclark/regexp2"
)

// Len is the JS length of s (UTF-16 code units).
func Len(s string) int {
	n := 0
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(s[i:])
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
		i += w
	}
	return n
}

// IsASCII reports whether s has only 7-bit characters (then byte and UTF-16 indexes agree).
func IsASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

// Slice is s.slice(a, b) in UTF-16 units (negative indexes count from the end, like JS). A cut through a
// surrogate pair keeps the half as U+FFFD, which is what JSON.stringify would emit for a lone surrogate's char.
func Slice(s string, a, b int) string {
	if IsASCII(s) {
		n := len(s)
		a, b = clampRange(a, b, n)
		return s[a:b]
	}
	u := utf16.Encode([]rune(s))
	n := len(u)
	a, b = clampRange(a, b, n)
	return string(utf16.Decode(u[a:b]))
}

func clampRange(a, b, n int) (int, int) {
	if a < 0 {
		a += n
		if a < 0 {
			a = 0
		}
	}
	if b < 0 {
		b += n
		if b < 0 {
			b = 0
		}
	}
	if a > n {
		a = n
	}
	if b > n {
		b = n
	}
	if b < a {
		b = a
	}
	return a, b
}

// Head is s.slice(0, n).
func Head(s string, n int) string { return Slice(s, 0, n) }

// Re is a compiled JS-style regex.
type Re struct{ r *regexp2.Regexp }

// MustRe compiles a JS regex source with flags ("i", "g" ignored, "m", "s", "u" ignored).
func MustRe(src, flags string) *Re {
	opt := regexp2.RegexOptions(regexp2.ECMAScript)
	if strings.Contains(flags, "i") {
		opt |= regexp2.IgnoreCase
	}
	if strings.Contains(flags, "m") {
		opt |= regexp2.Multiline
	}
	if strings.Contains(flags, "s") {
		opt = (opt &^ regexp2.ECMAScript) | regexp2.Singleline
	}
	r := regexp2.MustCompile(src, opt)
	r.MatchTimeout = 2 * time.Second
	return &Re{r}
}

// MustReNoECMA compiles without ECMAScript mode (needed for constructs regexp2's ECMAScript mode rejects,
// e.g. lookbehind or \p classes). Semantics are .NET's, which match JS for the patterns we use.
func MustReNoECMA(src, flags string) *Re {
	opt := regexp2.RegexOptions(regexp2.None)
	if strings.Contains(flags, "i") {
		opt |= regexp2.IgnoreCase
	}
	if strings.Contains(flags, "m") {
		opt |= regexp2.Multiline
	}
	if strings.Contains(flags, "s") {
		opt |= regexp2.Singleline
	}
	r := regexp2.MustCompile(src, opt)
	r.MatchTimeout = 2 * time.Second
	return &Re{r}
}

// Test is re.test(s).
func (re *Re) Test(s string) bool {
	ok, err := re.r.MatchString(s)
	return err == nil && ok
}

// Match is one match: the full text, groups (index 0 = whole), and the UTF-16 start index.
type Match struct {
	Groups []string
	Has    []bool
	Index  int // rune index (regexp2 works on runes)
}

// Exec returns the first match or nil.
func (re *Re) Exec(s string) *Match {
	m, err := re.r.FindStringMatch(s)
	if err != nil || m == nil {
		return nil
	}
	return toMatch(m)
}

func toMatch(m *regexp2.Match) *Match {
	gs := m.Groups()
	out := &Match{Groups: make([]string, len(gs)), Has: make([]bool, len(gs)), Index: m.Index}
	for i, g := range gs {
		if len(g.Captures) > 0 {
			out.Groups[i] = g.String()
			out.Has[i] = true
		}
	}
	return out
}

// All returns every non-overlapping match (like matchAll with /g).
func (re *Re) All(s string) []*Match {
	var out []*Match
	m, err := re.r.FindStringMatch(s)
	for err == nil && m != nil {
		out = append(out, toMatch(m))
		m, err = re.r.FindNextMatch(m)
	}
	return out
}

// ReplaceFunc is s.replace(/re/g, fn).
func (re *Re) ReplaceFunc(s string, fn func(m *Match) string) string {
	out, err := re.r.ReplaceFunc(s, func(m regexp2.Match) string { return fn(toMatch(&m)) }, -1, -1)
	if err != nil {
		return s
	}
	return out
}

// ReplaceFirstFunc is s.replace(/re/, fn) (first match only).
func (re *Re) ReplaceFirstFunc(s string, fn func(m *Match) string) string {
	out, err := re.r.ReplaceFunc(s, func(m regexp2.Match) string { return fn(toMatch(&m)) }, -1, 1)
	if err != nil {
		return s
	}
	return out
}

// Replace is s.replace(/re/g, lit) with a literal replacement (no $ expansion).
func (re *Re) Replace(s, lit string) string {
	return re.ReplaceFunc(s, func(*Match) string { return lit })
}

// Raw exposes the underlying regexp2 value.
func (re *Re) Raw() *regexp2.Regexp { return re.r }

// NowMs is Date.now().
func NowMs() float64 { return float64(time.Now().UnixMilli()) }
