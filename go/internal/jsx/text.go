package jsx

import (
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// SpaceClass is a Go regexp character class body equal to JS \s.
const SpaceClass = `\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

// IsSpace is JS /\s/ for one code point, which is also the set String.prototype.trim removes. unicode.IsSpace differs:
// it takes U+0085 and misses U+FEFF.
func IsSpace(r rune) bool {
	switch r {
	case ' ', '\t', '\n', '\v', '\f', '\r', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// Trim is s.trim().
func Trim(s string) string { return strings.TrimFunc(s, IsSpace) }

// TrimStart is s.trimStart().
func TrimStart(s string) string { return strings.TrimLeftFunc(s, IsSpace) }

// TrimEnd is s.trimEnd().
func TrimEnd(s string) string { return strings.TrimRightFunc(s, IsSpace) }

// CollapseSpace is s.replace(/\s+/g, ' ').
func CollapseSpace(s string) string {
	need, prev := false, false
	for _, r := range s {
		sp := IsSpace(r)
		if sp && (r != ' ' || prev) {
			need = true
			break
		}
		prev = sp
	}
	if !need {
		return s
	}
	var sb strings.Builder
	sb.Grow(len(s))
	in := false
	for _, r := range s {
		if IsSpace(r) {
			if !in {
				sb.WriteByte(' ')
				in = true
			}
			continue
		}
		in = false
		sb.WriteRune(r)
	}
	return sb.String()
}

// RuneUnits is the number of UTF-16 code units of r.
func RuneUnits(r rune) int {
	if r >= 0x10000 {
		return 2
	}
	return 1
}

// WholeHead is the first n UTF-16 units of s, without the character that the cut would split (Head keeps its half as
// U+FFFD). It never copies.
func WholeHead(s string, n int) string {
	if len(s) <= n {
		return s
	}
	u := 0
	for i, r := range s {
		if u += RuneUnits(r); u > n {
			return s[:i]
		}
	}
	return s
}

// TrimHead is s.trim().slice(0, n): how ids and labels are bounded before they are kept.
func TrimHead(s string, n int) string { return Head(Trim(s), n) }

// Ellipsis cuts s to at most n UTF-16 units, the last one "…", and never splits a character. It does not look for
// secrets: text that can hold one is cut by redact.CutText.
func Ellipsis(s string, n int) string {
	if len(s) <= n || Len(s) <= n {
		return s
	}
	return WholeHead(s, n-1) + "…"
}

// Compare orders a and b like JS < and > on strings (UTF-16 code units), which differs from Go's byte order when a
// character beyond U+FFFF meets one in U+E000..U+FFFF.
func Compare(a, b string) int {
	for i := 0; i < len(a) && i < len(b); {
		if a[i] == b[i] && a[i] < utf8.RuneSelf {
			i++
			continue
		}
		ra, wa := utf8.DecodeRuneInString(a[i:])
		rb, wb := utf8.DecodeRuneInString(b[i:])
		if ra != rb {
			if (ra >= 0x10000) != (rb >= 0x10000) {
				ra, rb = firstUnit(ra), firstUnit(rb)
			}
			if ra < rb {
				return -1
			}
			return 1
		}
		if wa != wb { // an invalid byte against a real U+FFFD: go on behind both
			return Compare(a[i+wa:], b[i+wb:])
		}
		i += wa
	}
	switch {
	case len(a) < len(b):
		return -1
	case len(a) > len(b):
		return 1
	}
	return 0
}

// Less is a < b on JS strings.
func Less(a, b string) bool { return Compare(a, b) < 0 }

func firstUnit(r rune) rune {
	if r >= 0x10000 {
		r, _ = utf16.EncodeRune(r)
	}
	return r
}

// Lower is s.toLowerCase(): unlike strings.ToLower, U+0130 gives "i̇" and a capital sigma that ends a word gives "ς".
func Lower(s string) string {
	if IsASCII(s) {
		return strings.ToLower(s)
	}
	rs := []rune(s)
	var b strings.Builder
	b.Grow(len(s))
	for i, r := range rs {
		switch r {
		case 0x130:
			b.WriteString("i\u0307")
		case 0x3a3:
			b.WriteRune(LowerSigma(rs, i))
		default:
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String()
}

// LowerSigma is the lower case of the capital sigma rs[i]: "ς" at the end of a word, else "σ" (Unicode Final_Sigma).
func LowerSigma(rs []rune, i int) rune {
	before, after := false, false
	for k := i - 1; k >= 0; k-- {
		if !isCaseIgnorable(rs[k]) {
			before = isCased(rs[k])
			break
		}
	}
	for k := i + 1; k < len(rs); k++ {
		if !isCaseIgnorable(rs[k]) {
			after = isCased(rs[k])
			break
		}
	}
	if before && !after {
		return 0x3c2
	}
	return 0x3c3
}

// isCased approximates the Unicode Cased property.
func isCased(r rune) bool { return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r) }

// isCaseIgnorable approximates the Unicode Case_Ignorable property.
func isCaseIgnorable(r rune) bool {
	switch r {
	case '\'', '.', ':', '^', '`', 0xb7, 0x2018, 0x2019, 0x2024, 0xfe13, 0xfe52, 0xfe55, 0xff07, 0xff0e, 0xff1a:
		return true
	}
	return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}
