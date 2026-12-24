package stats

// JavaScript semantics the reference relies on: insertion-ordered maps (JS Map), rounding, string order,
// localeCompare, Number() parsing of query values, ISO day labels, and an untrusted-JSON accessor layer that
// reproduces JSON.parse + Object.entries order for the persisted archive.

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"kulis/internal/jsx"
)

// ---------------------------------------------------------------- numbers

// pos is the reference's `num`/`fin`: a finite positive number, else 0.
func pos(v float64) float64 {
	if jsx.IsFinite(v) && v > 0 {
		return v
	}
	return 0
}

// clampDays is the days parameter rule of activity()/daily(): nil/blank string = default, else Number(), NaN =
// default, then floor and clamp to 1..90.
func clampDays(days any, def int) int {
	var dn float64
	switch v := days.(type) {
	case nil:
		dn = math.NaN()
	case string:
		if jsx.Trim(v) == "" {
			dn = math.NaN()
		} else {
			dn = jsx.ToNumber(v)
		}
	case float64:
		dn = v
	case float32:
		dn = float64(v)
	case int:
		dn = float64(v)
	case int64:
		dn = float64(v)
	case int32:
		dn = float64(v)
	case bool:
		if v {
			dn = 1
		}
	case json.Number:
		dn = jsx.ToNumber(string(v))
	default:
		dn = math.NaN()
	}
	if math.IsNaN(dn) {
		return def
	}
	return int(math.Min(90, math.Max(1, math.Floor(dn))))
}

// ---------------------------------------------------------------- strings

// asciiCollation is the order ICU's root collation (Node's localeCompare) gives printable ASCII; letters share a
// primary weight per case pair.
const asciiCollation = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ"

var primaryWeight = func() [128]int {
	var w [128]int
	for i := range w {
		w[i] = i // control characters sort first, by code
	}
	n := 200
	for i := 0; i < len(asciiCollation); i++ {
		c := asciiCollation[i]
		if c >= 'A' && c <= 'Z' {
			w[c] = w[c+32]
			continue
		}
		w[c] = n
		n++
	}
	return w
}()

func primaryOf(r rune) int {
	if r < 128 {
		return primaryWeight[r]
	}
	if lr := []rune(strings.ToLower(string(r))); len(lr) == 1 && lr[0] != r {
		r = lr[0]
	}
	return 1000 + int(r)
}

// localeCompare approximates String.prototype.localeCompare (ICU root collation): punctuation before digits before
// letters, case-insensitive first, then lower case before upper case at the first difference. Exact for ASCII; other
// characters sort after ASCII letters by code point (ICU would interleave accented letters).
func localeCompare(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	for i := 0; i < len(ra) && i < len(rb); i++ {
		pa, pb := primaryOf(ra[i]), primaryOf(rb[i])
		if pa != pb {
			if pa < pb {
				return -1
			}
			return 1
		}
	}
	if len(ra) != len(rb) {
		if len(ra) < len(rb) {
			return -1
		}
		return 1
	}
	for i := range ra {
		if ra[i] != rb[i] {
			la, lb := strings.ToLower(string(ra[i])) == string(ra[i]), strings.ToLower(string(rb[i])) == string(rb[i])
			if la && !lb {
				return -1
			}
			if lb && !la {
				return 1
			}
			if ra[i] < rb[i] {
				return -1
			}
			return 1
		}
	}
	return 0
}

// ---------------------------------------------------------------- days

const (
	minMs  = 60000.0
	hourMs = 3600000.0
	dayMs  = 86400000.0
	// maxDateMs is the largest |ms| a JS Date accepts.
	maxDateMs = 8.64e15
)

var reDayLabel = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// dayLabel is new Date(day * DAY).toISOString().slice(0, 10).
func dayLabel(day int64) string {
	t := time.UnixMilli(day * 86400000).UTC()
	y, m, d := t.Date()
	var b []byte
	if y >= 0 && y <= 9999 {
		b = strconv.AppendInt(b, int64(y)+10000, 10)[1:]
	} else {
		if y < 0 {
			b = append(b, '-')
			y = -y
		} else {
			b = append(b, '+')
		}
		b = strconv.AppendInt(b, int64(y)+1000000, 10)
		b = append(b[:1], b[2:]...)
	}
	b = append(b, '-', byte('0'+int(m)/10), byte('0'+int(m)%10), '-', byte('0'+d/10), byte('0'+d%10))
	if len(b) > 10 {
		b = b[:10]
	}
	return string(b)
}

// labelDay is floor(Date.parse(label + 'T00:00:00Z') / DAY) for a label matching reDayLabel; ok=false = NaN.
// V8 accepts days 1..31 in any month (rolling over), like time.Date.
func labelDay(label string) (int64, bool) {
	y, _ := strconv.Atoi(label[0:4])
	m, _ := strconv.Atoi(label[5:7])
	d, _ := strconv.Atoi(label[8:10])
	if m < 1 || m > 12 || d < 1 || d > 31 {
		return 0, false
	}
	t := time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.UTC)
	return int64(math.Floor(float64(t.UnixMilli()) / dayMs)), true
}

// ---------------------------------------------------------------- untrusted JSON (archive)

// jobj is a JSON object with JS property order (integer-like keys ascending first, then insertion order).
type jobj struct {
	keys []string
	vals map[string]any
}

// MarshalJSON writes the object in its JS order.
func (o *jobj) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		buf.Write(kb)
		buf.WriteByte(':')
		vb, err := json.Marshal(o.vals[k])
		if err != nil {
			return nil, err
		}
		buf.Write(vb)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// decodeOrdered is JSON.parse with objects as *jobj (property order kept).
func decodeOrdered(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber() // a number beyond float64 is Infinity in JS (and skipped later), not a reason to lose the archive
	v, err := decodeValue(dec)
	if err != nil {
		return nil, err
	}
	return v, nil
}

func decodeValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			o := &jobj{vals: map[string]any{}}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				k, _ := kt.(string)
				v, err := decodeValue(dec)
				if err != nil {
					return nil, err
				}
				if _, dup := o.vals[k]; !dup {
					o.keys = append(o.keys, k)
				}
				o.vals[k] = v
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			jsx.SortKeys(o.keys)
			return o, nil
		case '[':
			arr := []any{}
			for dec.More() {
				v, err := decodeValue(dec)
				if err != nil {
					return nil, err
				}
				arr = append(arr, v)
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return arr, nil
		}
	case json.Number:
		f, _ := t.Float64()
		return f, nil
	}
	return tok, nil
}

type kv struct {
	k string
	v any
}

// isObject is `v && typeof v === 'object'` (arrays included).
func isObject(v any) bool {
	switch x := v.(type) {
	case map[string]any:
		return x != nil
	case *jobj:
		return x != nil
	case []any:
		return x != nil
	}
	return false
}

func isArray(v any) bool { _, ok := v.([]any); return ok }

// entries is Object.entries(v) for an object (arrays give their index keys).
func entries(v any) []kv {
	switch x := v.(type) {
	case *jobj:
		if x == nil {
			return nil
		}
		out := make([]kv, 0, len(x.keys))
		for _, k := range x.keys {
			out = append(out, kv{k, x.vals[k]})
		}
		return out
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		jsx.SortKeys(keys)
		out := make([]kv, 0, len(keys))
		for _, k := range keys {
			out = append(out, kv{k, x[k]})
		}
		return out
	case []any:
		out := make([]kv, 0, len(x))
		for i, e := range x {
			out = append(out, kv{strconv.Itoa(i), e})
		}
		return out
	}
	return nil
}

// prop is v[k] for a plain object (undefined -> nil, absent reported by ok).
func prop(v any, k string) (any, bool) {
	switch x := v.(type) {
	case *jobj:
		if x == nil {
			return nil, false
		}
		r, ok := x.vals[k]
		return r, ok
	case map[string]any:
		r, ok := x[k]
		return r, ok
	}
	return nil, false
}

func get(v any, k string) any { r, _ := prop(v, k); return r }

// fin is the archive's `fin`: a finite positive number, else 0.
func fin(v any) float64 {
	f, ok := jsx.Finite(v)
	if !ok || f <= 0 {
		return 0
	}
	return f
}

// plain converts a decoded JSON tree to map[string]any / []any (for values handed back to callers).
func plain(v any) any {
	switch x := v.(type) {
	case *jobj:
		m := make(map[string]any, len(x.keys))
		for _, k := range x.keys {
			m[k] = plain(x.vals[k])
		}
		return m
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[k] = plain(e)
		}
		return m
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = plain(e)
		}
		return out
	}
	return v
}
