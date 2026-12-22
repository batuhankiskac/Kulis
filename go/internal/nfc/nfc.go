// Package nfc implements Unicode Normalization Form C (String.prototype.normalize('NFC')) without external
// dependencies. The tables (tables.go) are generated from the Unicode character database; Hangul syllables are
// composed and decomposed algorithmically.
//
// The search index and the session-facts helpers use it so that a decomposed é (macOS file names) matches the
// precomposed é a user types, exactly as the original JS implementation does.
//
// Cost: a quick check returns the input unchanged (no allocation) for text that is already NFC, which is nearly all
// text; only text with a non-NFC or possibly-composing character takes the full decompose/reorder/compose path.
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

func decompose(dst []rune, r rune) []rune {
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

func compose(a, b rune) (rune, bool) {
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

// String returns the NFC form of s. Invalid UTF-8 bytes are kept as U+FFFD (like a JS string decoded from them).
func String(s string) string {
	if quickYes(s) {
		return s
	}
	buf := make([]rune, 0, utf8.RuneCountInString(s)+8)
	for _, r := range s {
		buf = decompose(buf, r)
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
	if len(buf) == 0 {
		return ""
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
			if comp, ok := compose(out[starter], r); ok {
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
	return string(out)
}
