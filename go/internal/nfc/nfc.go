// Package nfc is the one Unicode normalizer (String.prototype.normalize with 'NFC', 'NFD', 'NFKC' and 'NFKD') without external
// dependencies. The tables (tables.go) are generated from the Unicode character database and are plain static data, so
// nothing is parsed at start-up; Hangul syllables are composed and decomposed algorithmically.
//
// The vault, the hidden names, the search index and the session-facts helpers share it so that a decomposed é (macOS
// file names) matches the precomposed é a user types, exactly as the original JS implementation does.
//
// Cost: String's quick check returns the input unchanged (no allocation) for text that is already NFC, which is nearly
// all text; only text with a non-NFC or possibly-composing character takes the full decompose/reorder/compose path.
package nfc

import (
	"slices"
	"sort"
	"unicode/utf8"
)

const (
	sBase  = 0xAC00
	lBase  = 0x1100
	vBase  = 0x1161
	tBase  = 0x11A7
	lCount = 19
	vCount = 21
	tCount = 28
	nCount = vCount * tCount
	sCount = lCount * nCount
)

func inTab(tab []uint32, r rune) bool {
	i := sort.Search(len(tab), func(i int) bool { return tab[i] >= uint32(r) })
	return i < len(tab) && tab[i] == uint32(r)
}

// ccc is the canonical combining class of r.
func ccc(r rune) uint8 {
	if r < 0x300 {
		return 0
	}
	k := uint32(r) << 8
	i := sort.Search(len(cccTab), func(i int) bool { return cccTab[i] >= k })
	if i < len(cccTab) && cccTab[i]>>8 == uint32(r) {
		return uint8(cccTab[i] & 0xff)
	}
	return 0
}

func isJamoVT(r rune) bool {
	return (r >= vBase && r < vBase+vCount) || (r > tBase && r < tBase+tCount)
}

// quickYes reports whether s is certainly NFC already.
func quickYes(s string) bool {
	var last uint8
	for _, r := range s {
		if r < 0x300 {
			last = 0
			continue
		}
		if isJamoVT(r) || inTab(noTab[:], r) || inTab(maybeTab[:], r) {
			return false
		}
		c := ccc(r)
		if c != 0 && last > c {
			return false
		}
		last = c
	}
	return true
}

// compatOf is the compatibility decomposition of r, when it differs from the canonical one.
func compatOf(dst []rune, r rune) ([]rune, bool) {
	i := sort.Search(len(compatRuns), func(i int) bool { return compatRuns[i].hi >= r })
	if i == len(compatRuns) || r < compatRuns[i].lo {
		return dst, false
	}
	for _, x := range compatRuns[i].to {
		dst = append(dst, x+r-compatRuns[i].lo)
	}
	return dst, true
}

func decomposeRune(dst []rune, r rune) []rune {
	if r >= sBase && r < sBase+sCount {
		si := r - sBase
		dst = append(dst, lBase+si/nCount, vBase+(si%nCount)/tCount)
		if t := si % tCount; t != 0 {
			dst = append(dst, tBase+t)
		}
		return dst
	}
	if r < 0xC0 {
		return append(dst, r)
	}
	i := sort.Search(len(decompKeys), func(i int) bool { return decompKeys[i] >= uint32(r) })
	if i < len(decompKeys) && decompKeys[i] == uint32(r) {
		for _, x := range decompData[decompOffs[i]:decompOffs[i+1]] {
			dst = append(dst, rune(x))
		}
		return dst
	}
	return append(dst, r)
}

func composePair(a, b rune) (rune, bool) {
	if a >= lBase && a < lBase+lCount && b >= vBase && b < vBase+vCount {
		return sBase + ((a-lBase)*vCount+(b-vBase))*tCount, true
	}
	if a >= sBase && a < sBase+sCount && (a-sBase)%tCount == 0 && b > tBase && b < tBase+tCount {
		return a + (b - tBase), true
	}
	k := uint64(a)<<21 | uint64(b)
	i := sort.Search(len(compKeys), func(i int) bool { return compKeys[i] >= k })
	if i < len(compKeys) && compKeys[i] == k {
		return rune(compVals[i]), true
	}
	return 0, false
}

// String returns the NFC form of s. Text that is already NFC is returned as it is, invalid UTF-8 included.
func String(s string) string {
	if quickYes(s) {
		return s
	}
	return string(compose(decompose(s, false)))
}

// NFD returns the NFD form of s. Invalid UTF-8 bytes become U+FFFD (like a JS string decoded from them).
func NFD(s string) string {
	if below(s, 0xc0) {
		return s
	}
	return string(decompose(s, false))
}

// NFKC returns the NFKC form of s. Invalid UTF-8 bytes become U+FFFD.
func NFKC(s string) string {
	if below(s, 0xa0) {
		return s
	}
	return string(compose(decompose(s, true)))
}

// NFKD returns the NFKD form of s. Invalid UTF-8 bytes become U+FFFD.
func NFKD(s string) string {
	if below(s, 0xa0) {
		return s
	}
	return string(decompose(s, true))
}

// below reports whether every rune of s is under lim (then the form asked for is s itself).
func below(s string, lim rune) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			for _, r := range s[i:] {
				if r >= lim {
					return false
				}
			}
			return true
		}
	}
	return true
}

// decompose is the full decomposition of s (compatibility too when compat) in canonical order.
func decompose(s string, compat bool) []rune {
	buf := make([]rune, 0, utf8.RuneCountInString(s)+8)
	for _, r := range s {
		if compat {
			var ok bool
			if buf, ok = compatOf(buf, r); ok {
				continue
			}
		}
		buf = decomposeRune(buf, r)
	}
	// Canonical ordering: stable sort of every run of non-starters by combining class (not an insertion sort: that
	// took minutes on text holding one long run of combining marks).
	for i := 0; i < len(buf); i++ {
		if ccc(buf[i]) == 0 {
			continue
		}
		j, sorted := i+1, true
		for ; j < len(buf) && ccc(buf[j]) != 0; j++ {
			sorted = sorted && ccc(buf[j-1]) <= ccc(buf[j])
		}
		if !sorted {
			slices.SortStableFunc(buf[i:j], func(a, b rune) int { return int(ccc(a)) - int(ccc(b)) })
		}
		i = j
	}
	return buf
}

// compose recombines a decomposed, canonically ordered buf in place.
func compose(buf []rune) []rune {
	if len(buf) == 0 {
		return buf
	}
	out := buf[:1]
	starter := 0
	last := int(ccc(buf[0]))
	if last != 0 {
		starter = -1
		last = 256
	}
	for _, r := range buf[1:] {
		c := int(ccc(r))
		if starter >= 0 && (last < c || last == 0) {
			if comp, ok := composePair(out[starter], r); ok {
				out[starter] = comp
				continue
			}
		}
		if c == 0 {
			starter = len(out)
		}
		last = c
		out = append(out, r)
	}
	return out
}
