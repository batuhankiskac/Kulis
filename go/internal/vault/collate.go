package vault

// localeCompare approximates String.prototype.localeCompare (ICU root collation) for folder names in the tree:
// first by base letters (accents and case ignored; spaces and punctuation before symbols before digits before
// letters, letters by script), then by accents, then lower case before upper case, then by code units. Exact
// ICU tailoring is out of reach without CLDR data; this order agrees with it for ordinary names.

import (
	"unicode"

	"kulis/internal/jsx"
	"kulis/internal/nfc"
)

type collKey struct {
	class int
	base  rune
}

func collClass(r rune) int {
	switch {
	case jsx.IsSpace(r):
		return 0
	case unicode.IsPunct(r):
		return 1
	case unicode.IsSymbol(r):
		return 2
	case unicode.IsDigit(r):
		return 3
	case unicode.IsLetter(r):
		return 4
	}
	return 5
}

// primary splits s into base characters (marks dropped) with their classes, plus the accent and case marks.
func primary(s string) (keys []collKey, accents []rune, cases []int) {
	for _, r := range nfc.NFKD(s) {
		if unicode.Is(unicode.Mn, r) {
			accents = append(accents, r)
			continue
		}
		lr := unicode.ToLower(r)
		c := 0
		if lr != r {
			c = 1
		}
		cases = append(cases, c)
		keys = append(keys, collKey{collClass(r), lr})
	}
	return
}

func localeCompare(a, b string) int {
	ka, aa, ca := primary(a)
	kb, ab, cb := primary(b)
	for i := 0; i < len(ka) && i < len(kb); i++ {
		if ka[i].class != kb[i].class {
			return ka[i].class - kb[i].class
		}
		if ka[i].base != kb[i].base {
			if ka[i].base < kb[i].base {
				return -1
			}
			return 1
		}
	}
	if len(ka) != len(kb) {
		return len(ka) - len(kb)
	}
	for i := 0; i < len(aa) && i < len(ab); i++ {
		if aa[i] != ab[i] {
			return int(aa[i]) - int(ab[i])
		}
	}
	if len(aa) != len(ab) {
		return len(aa) - len(ab)
	}
	for i := 0; i < len(ca) && i < len(cb); i++ {
		if ca[i] != cb[i] {
			return ca[i] - cb[i]
		}
	}
	return jsx.Compare(a, b)
}
