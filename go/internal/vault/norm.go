package vault

// Unicode normalization (NFC, NFD, NFKC) for String.prototype.normalize parity. The standard library has no
// normalizer, so the decomposition, composition and combining-class data sit in normdata.txt (generated once from
// Python's unicodedata, plus the letters and digits of newer Unicode versions whose NFKC form is ASCII: for every
// code point, its full canonical / compatibility decomposition when it has one,
// the primary composites, and the non-zero canonical combining classes). Hangul syllables are algorithmic.
// The tables are parsed on first use only.

import (
	_ "embed"
	"slices"
	"strconv"
	"strings"
	"sync"
)

//go:embed normdata.txt
var normData string

type normTables struct {
	canon  map[rune][]rune
	compat map[rune][]rune
	comp   map[uint64]rune
	ccc    map[rune]uint8
}

var (
	normOnce sync.Once
	normT    *normTables
)

func tables() *normTables {
	normOnce.Do(func() {
		t := &normTables{canon: map[rune][]rune{}, compat: map[rune][]rune{}, comp: map[uint64]rune{}, ccc: map[rune]uint8{}}
		hex := func(s string) rune {
			v, _ := strconv.ParseUint(s, 16, 32)
			return rune(v)
		}
		for _, line := range strings.Split(normData, "\n") {
			if line == "" || line[0] == '#' {
				continue
			}
			f := strings.Fields(line)
			if len(f) < 3 {
				continue
			}
			switch f[0] {
			case "d", "k":
				seq := make([]rune, 0, len(f)-2)
				for _, x := range f[2:] {
					seq = append(seq, hex(x))
				}
				if f[0] == "d" {
					t.canon[hex(f[1])] = seq
				} else {
					t.compat[hex(f[1])] = seq
				}
			case "p":
				if len(f) == 4 {
					t.comp[uint64(hex(f[1]))<<21|uint64(hex(f[2]))] = hex(f[3])
				}
			case "m":
				if len(f) == 4 {
					c, _ := strconv.Atoi(f[3])
					for r := hex(f[1]); r <= hex(f[2]); r++ {
						t.ccc[r] = uint8(c)
					}
				}
			}
		}
		normT = t
	})
	return normT
}

const (
	hangulS = 0xac00
	hangulL = 0x1100
	hangulV = 0x1161
	hangulT = 0x11a7
	hangulN = 588
	hangulC = 11172
)

func (t *normTables) decompose(s string, compat bool) []rune {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if r >= hangulS && r < hangulS+hangulC {
			si := r - hangulS
			out = append(out, hangulL+si/hangulN, hangulV+(si%hangulN)/28)
			if ti := si % 28; ti != 0 {
				out = append(out, hangulT+ti)
			}
			continue
		}
		if compat {
			if d, ok := t.compat[r]; ok {
				out = append(out, d...)
				continue
			}
		}
		if d, ok := t.canon[r]; ok {
			out = append(out, d...)
			continue
		}
		out = append(out, r)
	}
	// Canonical ordering: a stable sort of each run of non-starters by combining class (not an insertion sort: that
	// took minutes on a note holding one long run of combining marks).
	for i := 0; i < len(out); i++ {
		if t.ccc[out[i]] == 0 {
			continue
		}
		j, sorted := i+1, true
		for ; j < len(out) && t.ccc[out[j]] != 0; j++ {
			sorted = sorted && t.ccc[out[j-1]] <= t.ccc[out[j]]
		}
		if !sorted {
			slices.SortStableFunc(out[i:j], func(a, b rune) int { return int(t.ccc[a]) - int(t.ccc[b]) })
		}
		i = j
	}
	return out
}

func (t *normTables) pair(a, b rune) (rune, bool) {
	if a >= hangulL && a < hangulL+19 && b >= hangulV && b < hangulV+21 {
		return hangulS + ((a-hangulL)*21+(b-hangulV))*28, true
	}
	if a >= hangulS && a < hangulS+hangulC && (a-hangulS)%28 == 0 && b > hangulT && b < hangulT+28 {
		return a + (b - hangulT), true
	}
	c, ok := t.comp[uint64(a)<<21|uint64(b)]
	return c, ok
}

func (t *normTables) compose(d []rune) []rune {
	if len(d) == 0 {
		return d
	}
	starterPos := 0
	starter := d[0]
	last := int(t.ccc[starter])
	if last != 0 {
		last = 256
	}
	out := d[:1]
	for i := 1; i < len(d); i++ {
		ch := d[i]
		cc := int(t.ccc[ch])
		if c, ok := t.pair(starter, ch); ok && (last < cc || last == 0) {
			out[starterPos] = c
			starter = c
			continue
		}
		if cc == 0 {
			starterPos = len(out)
			starter = ch
		}
		last = cc
		out = append(out, ch)
	}
	return out
}

// below reports whether every rune of s is under lim (then NFC / NFD of s may be s itself).
func below(s string, lim rune) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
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

// nfc is s.normalize('NFC').
func nfc(s string) string {
	if below(s, 0x300) {
		return s
	}
	t := tables()
	out := string(t.compose(t.decompose(s, false)))
	if out == s {
		return s
	}
	return out
}

// nfd is s.normalize('NFD').
func nfd(s string) string {
	if below(s, 0xc0) {
		return s
	}
	out := string(tables().decompose(s, false))
	if out == s {
		return s
	}
	return out
}

// nfkc is s.normalize('NFKC').
func nfkc(s string) string {
	if below(s, 0xa0) {
		return s
	}
	t := tables()
	return string(t.compose(t.decompose(s, true)))
}
