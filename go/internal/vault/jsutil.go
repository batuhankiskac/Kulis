package vault

import (
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// isJSSpace reports whether r is in the JS `\s` class (also the set String.prototype.trim strips).
func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// isLineTerm reports whether r is a JS line terminator (what `.` does not match).
func isLineTerm(r rune) bool { return r == '\n' || r == '\r' || r == 0x2028 || r == 0x2029 }

// hasLineTerm reports whether s holds a JS line terminator.
func hasLineTerm(s string) bool {
	if strings.ContainsAny(s, "\n\r") {
		return true
	}
	return strings.ContainsRune(s, 0x2028) || strings.ContainsRune(s, 0x2029)
}

// startsWithSpace is /^\s/.test(s).
func startsWithSpace(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeRuneInString(s)
	return isJSSpace(r)
}

// endsWithSpace is /\s$/.test(s).
func endsWithSpace(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeLastRuneInString(s)
	return isJSSpace(r)
}

// spaceRunLen is the byte length of the leading JS whitespace run of s.
func spaceRunLen(s string) int {
	i := 0
	for i < len(s) {
		if c := s[i]; c < 0x80 {
			if !isJSSpace(rune(c)) {
				return i
			}
			i++
			continue
		}
		r, w := utf8.DecodeRuneInString(s[i:])
		if !isJSSpace(r) {
			return i
		}
		i += w
	}
	return i
}

func jsTrim(s string) string      { return strings.TrimFunc(s, isJSSpace) }
func jsTrimStart(s string) string { return strings.TrimLeftFunc(s, isJSSpace) }
func jsTrimEnd(s string) string   { return strings.TrimRightFunc(s, isJSSpace) }

// isBlank is !s.trim().
func isBlank(s string) bool { return spaceRunLen(s) == len(s) }

// units is the UTF-16 width of r.
func units(r rune) int {
	if r >= 0x10000 {
		return 2
	}
	return 1
}

// jsLen is s.length (UTF-16 code units).
func jsLen(s string) int {
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c < 0x80 || c >= 0xc0 && c < 0xf0:
			n++
		case c >= 0xf0:
			n += 2
		}
	}
	return n
}

// unitsToByte is the byte offset of UTF-16 index u in s (len(s) when past the end). An index inside a surrogate
// pair maps to the start of that character.
func unitsToByte(s string, u int) int {
	if u <= 0 {
		return 0
	}
	n := 0
	for i := 0; i < len(s); {
		if n >= u {
			return i
		}
		c := s[i]
		if c < 0x80 {
			n++
			i++
			continue
		}
		r, w := utf8.DecodeRuneInString(s[i:])
		if n+units(r) > u {
			return i
		}
		n += units(r)
		i += w
	}
	return len(s)
}

// byteToUnits is the UTF-16 index of byte offset b in s.
func byteToUnits(s string, b int) int {
	if b > len(s) {
		b = len(s)
	}
	return jsLen(s[:b])
}

// jsHead is s.slice(0, n) in UTF-16 units (a cut through a surrogate pair drops the whole character).
func jsHead(s string, n int) string {
	if n >= len(s) {
		return s
	}
	return s[:unitsToByte(s, n)]
}

// jsLess is JS `a < b` (UTF-16 code unit order).
func jsLess(a, b string) bool { return jsCompare(a, b) < 0 }

// jsCompare orders a and b by UTF-16 code units.
func jsCompare(a, b string) int {
	for i, j := 0, 0; ; {
		if i >= len(a) || j >= len(b) {
			switch {
			case i >= len(a) && j >= len(b):
				return 0
			case i >= len(a):
				return -1
			default:
				return 1
			}
		}
		if a[i] < 0x80 && b[j] < 0x80 {
			if a[i] != b[j] {
				if a[i] < b[j] {
					return -1
				}
				return 1
			}
			i++
			j++
			continue
		}
		ra, wa := utf8.DecodeRuneInString(a[i:])
		rb, wb := utf8.DecodeRuneInString(b[j:])
		if ra != rb {
			ua, ub := firstUnit(ra), firstUnit(rb)
			if ua != ub {
				if ua < ub {
					return -1
				}
				return 1
			}
			if ra < rb {
				return -1
			}
			return 1
		}
		i += wa
		j += wb
	}
}

func firstUnit(r rune) rune {
	if r >= 0x10000 {
		h, _ := utf16.EncodeRune(r)
		return h
	}
	return r
}

// cmpPath is the vault's path order: shorter (UTF-16 length) first, then code unit order.
func cmpPath(a, b string) int {
	if la, lb := jsLen(a), jsLen(b); la != lb {
		return la - lb
	}
	return jsCompare(a, b)
}

// isCased approximates the Unicode Cased property.
func isCased(r rune) bool { return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r) }

// isCaseIgnorable approximates the Unicode Case_Ignorable property.
func isCaseIgnorable(r rune) bool {
	switch r {
	case '\'', '.', ':', '^', '`', 0xb7, 0x2019, 0x2018, 0x2024, 0xfe13, 0xfe52, 0xfe55, 0xff07, 0xff0e, 0xff1a:
		return true
	}
	return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}

// jsLower is String.prototype.toLowerCase: per-character lower case, U+0130 to "i̇", and the final sigma rule.
func jsLower(s string) string {
	ascii := true
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			ascii = false
			break
		}
	}
	if ascii {
		return strings.ToLower(s)
	}
	rs := []rune(s)
	var b strings.Builder
	b.Grow(len(s))
	for i, r := range rs {
		switch {
		case r == 0x130:
			b.WriteString("i\u0307")
		case r == 0x3a3:
			if finalSigma(rs, i) {
				b.WriteRune(0x3c2)
			} else {
				b.WriteRune(0x3c3)
			}
		default:
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String()
}

func finalSigma(rs []rune, i int) bool {
	before := false
	for k := i - 1; k >= 0; k-- {
		if isCaseIgnorable(rs[k]) {
			continue
		}
		before = isCased(rs[k])
		break
	}
	if !before {
		return false
	}
	for k := i + 1; k < len(rs); k++ {
		if isCaseIgnorable(rs[k]) {
			continue
		}
		return !isCased(rs[k])
	}
	return true
}

// utf8Text is Buffer.toString('utf8'): every maximal invalid subpart (a cut-off character, or one stray byte) becomes
// one U+FFFD.
func utf8Text(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	var sb strings.Builder
	sb.Grow(len(b) + 16)
	for len(b) > 0 {
		r, w := utf8.DecodeRune(b)
		if r == utf8.RuneError && w <= 1 {
			sb.WriteRune(utf8.RuneError)
			// The longest prefix that some continuation bytes would complete is one subpart.
			w = 1
			for n := min(3, len(b)); n > 1; n-- {
				if !utf8.FullRune(b[:n]) {
					w = n
					break
				}
			}
			b = b[w:]
			continue
		}
		sb.Write(b[:w])
		b = b[w:]
	}
	return sb.String()
}

// decodeURIComponent decodes %XX escapes; ok is false where JS would throw a URIError.
func decodeURIComponent(s string) (string, bool) {
	if !strings.Contains(s, "%") {
		return s, true
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			out = append(out, s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", false
		}
		h, ok1 := unhex(s[i+1])
		l, ok2 := unhex(s[i+2])
		if !ok1 || !ok2 {
			return "", false
		}
		out = append(out, h<<4|l)
		i += 2
	}
	if !utf8.Valid(out) {
		return "", false
	}
	return string(out), true
}

func unhex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

// jsNumber is Number(s) for a query parameter (NaN when JS would give NaN).
func jsNumber(s string) float64 {
	t := jsTrim(s)
	if t == "" {
		return 0
	}
	if len(t) > 2 && t[0] == '0' {
		base := 0
		switch t[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			if strings.Contains(t[2:], "_") {
				return math.NaN()
			}
			v, err := strconv.ParseUint(t[2:], base, 64)
			if err != nil {
				return math.NaN()
			}
			return float64(v)
		}
	}
	switch t {
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		if !(c >= '0' && c <= '9' || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') {
			return math.NaN()
		}
	}
	v, err := strconv.ParseFloat(t, 64)
	if err != nil {
		return math.NaN()
	}
	return v
}

// jsNumString is String(n) for a JS number.
func jsNumString(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	a := math.Abs(f)
	if a >= 1e21 || a < 1e-6 {
		s := strconv.FormatFloat(f, 'e', -1, 64)
		// Go writes e+21 / e-07; JS writes e+21 / e-7.
		if i := strings.IndexByte(s, 'e'); i >= 0 {
			mant, exp := s[:i], s[i+1:]
			sign := exp[0]
			exp = strings.TrimLeft(exp[1:], "0")
			if exp == "" {
				exp = "0"
			}
			s = mant + "e" + string(sign) + exp
		}
		return s
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// jsRound is Math.round.
func jsRound(x float64) float64 { return math.Floor(x + 0.5) }
