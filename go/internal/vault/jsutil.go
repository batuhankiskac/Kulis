package vault

import (
	"strings"
	"unicode/utf8"

	"kulis/internal/jsx"
)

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
	return jsx.IsSpace(r)
}

// endsWithSpace is /\s$/.test(s).
func endsWithSpace(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeLastRuneInString(s)
	return jsx.IsSpace(r)
}

// spaceRunLen is the byte length of the leading JS whitespace run of s.
func spaceRunLen(s string) int {
	i := 0
	for i < len(s) {
		if c := s[i]; c < 0x80 {
			if !jsx.IsSpace(rune(c)) {
				return i
			}
			i++
			continue
		}
		r, w := utf8.DecodeRuneInString(s[i:])
		if !jsx.IsSpace(r) {
			return i
		}
		i += w
	}
	return i
}

// isBlank is !s.trim().
func isBlank(s string) bool { return spaceRunLen(s) == len(s) }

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
		if n+jsx.RuneUnits(r) > u {
			return i
		}
		n += jsx.RuneUnits(r)
		i += w
	}
	return len(s)
}

// byteToUnits is the UTF-16 index of byte offset b in s.
func byteToUnits(s string, b int) int {
	if b > len(s) {
		b = len(s)
	}
	return jsx.Len(s[:b])
}

// cmpPath is the vault's path order: shorter (UTF-16 length) first, then code unit order.
func cmpPath(a, b string) int {
	if la, lb := jsx.Len(a), jsx.Len(b); la != lb {
		return la - lb
	}
	return jsx.Compare(a, b)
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
