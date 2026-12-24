package safe

import (
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/jv"
)

// CountRaw is safeCount() of an untrusted JSON value: numbers and numeric strings; anything else is 0.
func CountRaw(r jv.Raw) int64 {
	switch r.Kind() {
	case jv.Num:
		f, _ := r.Num()
		return SafeCount(f)
	case jv.Str:
		s := r.S()
		if jsx.Trim(s) == "" {
			return 0
		}
		return SafeCount(jsx.ToNumber(s))
	}
	return 0
}

// CountAny is safeCount() of a database value (int64, float64, numeric string; anything else 0).
func CountAny(v any) int64 {
	switch x := v.(type) {
	case int64:
		return SafeCount(float64(x))
	case int:
		return SafeCount(float64(x))
	case float64:
		return SafeCount(x)
	case string:
		if jsx.Trim(x) == "" {
			return 0
		}
		return SafeCount(jsx.ToNumber(x))
	}
	return 0
}

// CostRaw is safeCost() of a JSON value (numbers only).
func CostRaw(r jv.Raw) *float64 {
	f, ok := r.Num()
	if !ok {
		return nil
	}
	return SafeCost(&f)
}

// CostAny is safeCost() of a database value (int64/float64 only).
func CostAny(v any) *float64 {
	switch x := v.(type) {
	case int64:
		f := float64(x)
		return SafeCost(&f)
	case float64:
		return SafeCost(&x)
	}
	return nil
}

// MaxFutureMs: timestamps further ahead are corrupt (or a skewed clock).
const MaxFutureMs = 31 * 24 * 3600e3

var (
	digitsOnly = regexp.MustCompile(`^\d+(\.\d+)?$`)
	// ISO-like dates the adapters see; the second form is what V8's fallback parser also accepts.
	isoRe = regexp.MustCompile(`^(\d{4})-(\d{1,2})-(\d{1,2})(?:([Tt ])(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?( ?(?:Z|z|UTC|GMT|[+-]\d{2}:?\d{2}))?$`)
)

// ParseDate is Date.parse for the date formats Kulis meets: ISO 8601 / RFC 3339 with or without fraction and
// zone (Z, ±hh:mm, ±hhmm), date-only (UTC when zero-padded ISO), a date-time without zone (local time), a year and
// month (UTC), and RFC 1123. Out-of-range days roll over like V8. Anything else -> NaN.
func ParseDate(s string) float64 {
	m := isoRe.FindStringSubmatch(s)
	if m == nil {
		for _, layout := range []string{"2006-01", time.RFC1123, time.RFC1123Z} {
			if t, err := time.Parse(layout, s); err == nil {
				return float64(t.UnixMilli())
			}
		}
		return math.NaN()
	}
	atoi := func(x string) int { n, _ := strconv.Atoi(x); return n }
	y, mo, d := atoi(m[1]), atoi(m[2]), atoi(m[3])
	if mo < 1 || mo > 12 || d < 1 || d > 31 {
		return math.NaN()
	}
	hasTime := m[5] != ""
	h, mi, sec, ms := 0, 0, 0, 0
	if hasTime {
		h, mi = atoi(m[5]), atoi(m[6])
		if m[7] != "" {
			sec = atoi(m[7])
		}
		if m[8] != "" {
			f := m[8]
			if len(f) > 3 {
				f = f[:3]
			}
			for len(f) < 3 {
				f += "0"
			}
			ms = atoi(f)
		}
		if mi > 59 || sec > 59 || h > 24 || (h == 24 && (mi != 0 || sec != 0 || ms != 0)) {
			return math.NaN()
		}
	}
	loc := time.Local
	isoDateOnly := !hasTime && len(m[2]) == 2 && len(m[3]) == 2 && m[9] == ""
	if isoDateOnly {
		loc = time.UTC
	}
	var off int
	if z := m[9]; z != "" {
		if len(z) != len(strings.TrimLeft(z, " ")) && m[4] != " " {
			return math.NaN() // "... UTC" / "... +0300" only after the "YYYY-MM-DD hh:mm" form
		}
		z = strings.TrimLeft(z, " ")
		loc = time.UTC
		if z[0] == '+' || z[0] == '-' {
			zz := strings.ReplaceAll(z[1:], ":", "")
			if atoi(zz[:2]) > 23 || atoi(zz[2:]) > 59 {
				return math.NaN()
			}
			off = (atoi(zz[:2])*60 + atoi(zz[2:])) * 60
			if z[0] == '-' {
				off = -off
			}
		}
	}
	t := time.Date(y, time.Month(mo), d, h, mi, sec, ms*1e6, loc)
	return float64(t.UnixMilli()) - float64(float64(off)*1000)
}

// ToMs is the JS toMs(v): epoch ms from an ISO string / epoch seconds / epoch ms (number or digit string);
// ok=false when unparseable, <= 0, or more than maxAhead (default MaxFutureMs) beyond the real clock.
// v may be jv.Raw, string, float64, int64, int or nil.
func ToMs(v any, maxAhead ...float64) (float64, bool) {
	ahead := MaxFutureMs
	if len(maxAhead) > 0 {
		ahead = maxAhead[0]
	}
	var isNum, isStr bool
	var n float64
	var s string
	switch x := v.(type) {
	case jv.Raw:
		switch x.Kind() {
		case jv.Num:
			n, _ = x.Num()
			isNum = true
		case jv.Str:
			s = x.S()
			isStr = true
		}
	case string:
		s, isStr = x, true
	case float64:
		n, isNum = x, true
	case int64:
		n, isNum = float64(x), true
	case int:
		n, isNum = float64(x), true
	}
	if isStr && digitsOnly.MatchString(s) {
		n = jsx.ToNumber(s)
		isNum, isStr = true, false
	}
	t := math.NaN()
	if isNum && !math.IsNaN(n) && !math.IsInf(n, 0) {
		if n < 1e11 {
			t = jsx.Round(float64(n * 1000))
		} else {
			t = n
		}
	} else if isStr && s != "" {
		if sqlNaive.MatchString(s) { // SQLite datetime('now') text has no zone and is UTC (JS SQL_NAIVE)
			s = strings.Replace(s, " ", "T", 1) + "Z"
		}
		t = ParseDate(s)
	}
	if math.IsNaN(t) || t <= 0 {
		return 0, false
	}
	if t > jsx.NowMs()+ahead {
		return 0, false
	}
	return t, true
}

// The defaults of discovery: how far back Kulis looks and how many files of one harness it lists.
const (
	WindowMs = 30 * 86_400_000.0
	MaxFiles = 20_000
)

// CutoffMs interprets discover()'s sinceMs: < 1e12 is a window back from now, larger an absolute epoch.
func CutoffMs(sinceMs, now float64) float64 {
	if math.IsNaN(sinceMs) || math.IsInf(sinceMs, 0) {
		return 0
	}
	if sinceMs < 1e12 {
		return now - sinceMs
	}
	return sinceMs
}

// WalkOpts are WalkFiles' options.
type WalkOpts struct {
	MaxDepth   int // 0 = 8
	MaxFiles   int // 0 = the constant
	MinMtimeMs float64
	Accept     func(rel []string, name string) bool
}

// WalkedFile is one accepted file.
type WalkedFile struct {
	Path    string
	Rel     []string
	MtimeMs float64
	Size    int64
}

// MtimeMs is a file's mtime in epoch ms (fractional, like Node's stat.mtimeMs).
func MtimeMs(fi os.FileInfo) float64 {
	// Node's formula (sec*1e3 + nsec/1e6), which can differ from UnixNano()/1e6 in the last bit.
	t := fi.ModTime()
	return float64(float64(t.Unix())*1e3) + float64(t.Nanosecond())/1e6
}

var sqlNaive = regexp.MustCompile(`^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d(\.\d+)?)?$`)

// WalkFiles is the bounded, symlink-free directory walk: lists and stats only, newest first, <= MaxFiles.
func WalkFiles(root string, o WalkOpts) []WalkedFile {
	maxDepth := o.MaxDepth
	if maxDepth == 0 {
		maxDepth = 8
	}
	maxFiles := o.MaxFiles
	if maxFiles == 0 {
		maxFiles = MaxFiles
	}
	capN := maxFiles
	if capN < 1 {
		capN = 1
	}
	capN *= 4
	type item struct {
		dir   string
		rel   []string
		depth int
	}
	var out []WalkedFile
	stack := []item{{root, nil, 0}}
	for len(stack) > 0 && len(out) < capN {
		it := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := ReadDir(it.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			t := e.Type()
			if t&os.ModeSymlink != 0 {
				continue
			}
			full := filepath.Join(it.dir, e.Name())
			if t.IsDir() {
				if it.depth+1 < maxDepth {
					rel := append(append(make([]string, 0, len(it.rel)+1), it.rel...), e.Name())
					stack = append(stack, item{full, rel, it.depth + 1})
				}
			} else if regularEntry(e) {
				parts := append(append(make([]string, 0, len(it.rel)+1), it.rel...), e.Name())
				if o.Accept == nil || !o.Accept(parts, e.Name()) || IsDeniedPath(full) { // cheap test first
					continue
				}
				st, err := os.Stat(full)
				if err != nil {
					continue
				}
				mt := MtimeMs(st)
				if mt < o.MinMtimeMs {
					continue
				}
				out = append(out, WalkedFile{Path: full, Rel: parts, MtimeMs: mt, Size: st.Size()})
			}
		}
	}
	// Equal mtimes (copied or restored homes) are ordered by path, so the read order never depends on the directory order.
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].MtimeMs != out[j].MtimeMs {
			return out[i].MtimeMs > out[j].MtimeMs
		}
		return out[i].Path < out[j].Path
	})
	if maxFiles >= 0 && len(out) > maxFiles {
		out = out[:maxFiles]
	}
	return out
}

// regularEntry is IsRegular for a folder entry.
func regularEntry(e os.DirEntry) bool {
	if e.Type() != os.ModeIrregular {
		return e.Type().IsRegular()
	}
	fi, err := e.Info()
	return err == nil && IsRegular(fi)
}

// DirExists is true when p exists and is a directory (follows links, never fails).
func DirExists(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}
