package redact

import (
	"unicode"
	"unicode/utf16"

	"github.com/dlclark/regexp2"

	"kulis/internal/jsx"
)

// The redactor works on JS strings: sequences of UTF-16 code units. Every text is held as a []rune whose elements
// are code units (a surrogate pair is two elements), so indexes, lengths and the bounded scans below count exactly
// what the original JS implementation counts, and regexp2 (which matches over []rune) sees the same characters a non-unicode JS
// regex sees.
type units = []rune

func enc(s string) units {
	ascii := true
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			ascii = false
			break
		}
	}
	if ascii {
		out := make(units, len(s))
		for i := 0; i < len(s); i++ {
			out[i] = rune(s[i])
		}
		return out
	}
	rs := []rune(s)
	out := make(units, 0, len(rs))
	for _, r := range rs {
		if r >= 0x10000 {
			a, b := utf16.EncodeRune(r)
			out = append(out, a, b)
		} else {
			out = append(out, r)
		}
	}
	return out
}

// dec turns code units back into a Go string. A lone surrogate (only possible where the JS output would hold one
// too) becomes U+FFFD, as it would after JSON encoding in Go.
func dec(u units) string {
	ascii := true
	for _, c := range u {
		if c >= 0x80 {
			ascii = false
			break
		}
	}
	if ascii {
		b := make([]byte, len(u))
		for i, c := range u {
			b[i] = byte(c)
		}
		return string(b)
	}
	w := make([]uint16, len(u))
	for i, c := range u {
		w[i] = uint16(c)
	}
	return string(utf16.Decode(w))
}

func cat(parts ...units) units {
	n := 0
	for _, p := range parts {
		n += len(p)
	}
	out := make(units, 0, n)
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// sl is s.slice(a, b) with JS clamping (a, b >= 0 here).
func sl(s units, a, b int) units {
	if a < 0 {
		a = 0
	}
	if b > len(s) {
		b = len(s)
	}
	if a > b {
		return s[b:b]
	}
	return s[a:b]
}

func at(s units, i int) rune {
	if i < 0 || i >= len(s) {
		return -1
	}
	return s[i]
}

func indexOf(s units, lit string) int {
	n := len(lit)
	if n == 0 {
		return 0
	}
outer:
	for i := 0; i+n <= len(s); i++ {
		for k := 0; k < n; k++ {
			if s[i+k] != rune(lit[k]) {
				continue outer
			}
		}
		return i
	}
	return -1
}

func indexOfU(s, sub units) int {
	n := len(sub)
	if n == 0 {
		return 0
	}
outer:
	for i := 0; i+n <= len(s); i++ {
		for k := 0; k < n; k++ {
			if s[i+k] != sub[k] {
				continue outer
			}
		}
		return i
	}
	return -1
}

func lower1(c rune) rune {
	if c >= 'A' && c <= 'Z' {
		return c + 32
	}
	return c
}

// containsFold reports whether s contains the ASCII word lit, ASCII case-insensitively (a cheap prefilter for
// regexes compiled with explicit [Xx] classes).
func containsFold(s units, lit string) bool {
	n := len(lit)
outer:
	for i := 0; i+n <= len(s); i++ {
		for k := 0; k < n; k++ {
			if lower1(s[i+k]) != rune(lit[k]) {
				continue outer
			}
		}
		return true
	}
	return false
}

func hasPrefix(s units, lit string) bool {
	if len(s) < len(lit) {
		return false
	}
	for k := 0; k < len(lit); k++ {
		if s[k] != rune(lit[k]) {
			return false
		}
	}
	return true
}

func startsWithAt(s units, i int, lit string) bool {
	if i < 0 || i > len(s) {
		return false
	}
	return hasPrefix(s[i:], lit)
}

func eqStr(s units, lit string) bool { return len(s) == len(lit) && hasPrefix(s, lit) }

// isJSSpace is JS \s: WhiteSpace (TAB VT FF SP NBSP ZWNBSP and every Zs) plus LineTerminator (LF CR LS PS).
func isJSSpace(c rune) bool {
	switch c {
	case '\t', '\n', 0x0B, '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return c >= 0x2000 && c <= 0x200A
}

// wsClass is the body of a character class equal to JS \s (for regexp2 patterns, which are compiled without
// ECMAScript mode: there \s would also take U+0085 and miss U+FEFF).
const wsClass = `\t\n\x0B\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF`

func trim(s units) units {
	a, b := 0, len(s)
	for a < b && isJSSpace(s[a]) {
		a++
	}
	for b > a && isJSSpace(s[b-1]) {
		b--
	}
	return s[a:b]
}

func trimEnd(s units) units {
	b := len(s)
	for b > 0 && isJSSpace(s[b-1]) {
		b--
	}
	return s[:b]
}

func isBlank(s units) bool { return len(trim(s)) == 0 }

// jsLower is String.prototype.toLowerCase for the set lookups below (all set members are ASCII). U+0130 lowercases
// to "i\u0307" in JS (two units), so it can never produce an ASCII word; Go's unicode.ToLower would give 'i'.
func jsLower(s units) string {
	out := make([]rune, 0, len(s))
	for _, c := range s {
		switch {
		case c < 0x80:
			out = append(out, lower1(c))
		case c == 0x130:
			out = append(out, 'i', 0x307)
		case c >= 0xD800 && c <= 0xDFFF:
			out = append(out, 0xFFFD)
		default:
			out = append(out, unicode.ToLower(c))
		}
	}
	return string(out)
}

func isUpper(c rune) bool  { return c >= 'A' && c <= 'Z' }
func isLower(c rune) bool  { return c >= 'a' && c <= 'z' }
func isDigit(c rune) bool  { return c >= '0' && c <= '9' }
func isAlpha(c rune) bool  { return isUpper(c) || isLower(c) }
func isAlnum(c rune) bool  { return isAlpha(c) || isDigit(c) }
func isWord(c rune) bool   { return isAlnum(c) || c == '_' }
func isIdent(c rune) bool  { return isWord(c) || c == '$' }
func isIdent0(c rune) bool { return isAlpha(c) || c == '_' || c == '$' }

func any1(s units, f func(rune) bool) bool {
	for _, c := range s {
		if f(c) {
			return true
		}
	}
	return false
}

func all1(s units, f func(rune) bool) bool {
	for _, c := range s {
		if !f(c) {
			return false
		}
	}
	return true
}

func inSet(c rune, set string) bool {
	for i := 0; i < len(set); i++ {
		if rune(set[i]) == c {
			return true
		}
	}
	return false
}

// ---- regexp2 over code units

type rx struct{ re *regexp2.Regexp }

// mre compiles a pattern written in .NET syntax that reproduces the JS one: no ECMAScript mode (it rejects
// lookbehind), so \w \d \b \s and $ are spelled out explicitly in every pattern ([A-Za-z0-9_], [0-9], lookarounds,
// wsClass, \z) and case-insensitivity is written as [Xx] classes (JS /i without /u folds ASCII letters only here).
// They run without a match timeout: exec reads a timeout as "no match", so on a busy machine a slow scan would leave a
// secret in the text. The patterns are linear (TestLinear).
func mre(src string) rx {
	re := jsx.MustReNoECMA(src, "").Raw()
	re.MatchTimeout = regexp2.DefaultMatchTimeout
	return rx{re}
}

type match struct {
	idx, end int
	groups   [][2]int // [start, end) per group, start -1 when the group did not participate
}

func (m *match) g(s units, i int) units {
	if i >= len(m.groups) || m.groups[i][0] < 0 {
		return nil
	}
	return s[m.groups[i][0]:m.groups[i][1]]
}

func (m *match) has(i int) bool { return i < len(m.groups) && m.groups[i][0] >= 0 }

// exec is re.exec(s) with lastIndex = from (nil when no match, like JS once lastIndex passed the end).
func (r rx) exec(s units, from int) *match {
	if from > len(s) {
		return nil
	}
	m, err := r.re.FindRunesMatchStartingAt(s, from)
	if err != nil || m == nil {
		return nil
	}
	gs := m.Groups()
	out := &match{idx: m.Index, end: m.Index + m.Length, groups: make([][2]int, len(gs))}
	for i := range gs {
		g := &gs[i]
		if len(g.Captures) == 0 {
			out.groups[i] = [2]int{-1, -1}
		} else {
			out.groups[i] = [2]int{g.Index, g.Index + g.Length}
		}
	}
	return out
}

func (r rx) test(s units) bool { return r.exec(s, 0) != nil }

// replaceAll is s.replace(/re/g, fn).
func (r rx) replaceAll(s units, fn func(m *match) units) units {
	var out units
	last, pos := 0, 0
	changed := false
	for pos <= len(s) {
		m := r.exec(s, pos)
		if m == nil {
			break
		}
		if !changed {
			out = make(units, 0, len(s)+16)
			changed = true
		}
		out = append(out, s[last:m.idx]...)
		out = append(out, fn(m)...)
		last = m.end
		if m.end == m.idx {
			pos = m.end + 1
		} else {
			pos = m.end
		}
	}
	if !changed {
		return s
	}
	return append(out, s[last:]...)
}
