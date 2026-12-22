package stats

// JavaScript semantics the reference relies on: insertion-ordered maps (JS Map), rounding, string order,
// localeCompare, Number() parsing of query values, ISO day labels, and an untrusted-JSON accessor layer that
// reproduces JSON.parse + Object.entries order for the persisted archive.

import (
	"bytes"
	"encoding/json"
	"iter"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

// ---------------------------------------------------------------- ordered map (JS Map semantics)

// omap keeps insertion order like a JS Map: set() on an existing key keeps its position, delete + set moves it to
// the end. Deleted slots are tombstones, compacted when they outnumber the live entries.
type omap[K comparable, V any] struct {
	idx  map[K]int
	ents []oent[K, V]
	dead int
	head int // no live entry before this index
}

type oent[K comparable, V any] struct {
	k  K
	v  V
	ok bool
}

func newOmap[K comparable, V any]() *omap[K, V] { return &omap[K, V]{idx: map[K]int{}} }

func (m *omap[K, V]) get(k K) (V, bool) {
	if i, ok := m.idx[k]; ok {
		return m.ents[i].v, true
	}
	var z V
	return z, false
}

func (m *omap[K, V]) has(k K) bool { _, ok := m.idx[k]; return ok }

func (m *omap[K, V]) set(k K, v V) {
	if i, ok := m.idx[k]; ok {
		m.ents[i].v = v
		return
	}
	m.idx[k] = len(m.ents)
	m.ents = append(m.ents, oent[K, V]{k: k, v: v, ok: true})
}

func (m *omap[K, V]) del(k K) bool {
	i, ok := m.idx[k]
	if !ok {
		return false
	}
	delete(m.idx, k)
	var z oent[K, V]
	m.ents[i] = z
	m.dead++
	if m.dead > 32 && m.dead*2 > len(m.ents) {
		m.compact()
	}
	return true
}

func (m *omap[K, V]) compact() {
	out := make([]oent[K, V], 0, len(m.idx))
	for _, e := range m.ents {
		if e.ok {
			m.idx[e.k] = len(out)
			out = append(out, e)
		}
	}
	m.ents = out
	m.dead = 0
	m.head = 0
}

func (m *omap[K, V]) size() int { return len(m.idx) }

// firstKey is the oldest live key (JS map.keys().next().value).
func (m *omap[K, V]) firstKey() (K, bool) {
	for m.head < len(m.ents) && !m.ents[m.head].ok {
		m.head++
	}
	if m.head < len(m.ents) {
		return m.ents[m.head].k, true
	}
	var z K
	return z, false
}

// all iterates in insertion order. The map must not be modified during the iteration.
func (m *omap[K, V]) all() iter.Seq2[K, V] {
	return func(yield func(K, V) bool) {
		for i := m.head; i < len(m.ents); i++ {
			if e := m.ents[i]; e.ok && !yield(e.k, e.v) {
				return
			}
		}
	}
}

func (m *omap[K, V]) clear() { *m = omap[K, V]{idx: map[K]int{}} }

// ---------------------------------------------------------------- numbers

func finite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// jsRound is Math.round (half toward +Infinity); -0 becomes 0 (JSON.stringify(-0) is "0").
func jsRound(x float64) float64 {
	if !finite(x) {
		return x
	}
	r := math.Floor(x)
	if x-r >= 0.5 {
		r++
	}
	if r == 0 {
		return 0
	}
	return r
}

// r9 rounds USD to 1e-9 like the reference.
func r9(x float64) float64 {
	v := jsRound(float64(x*1e9)) / 1e9
	if v == 0 {
		return 0
	}
	return v
}

func r2(x float64) float64 { return jsRound(float64(x*100)) / 100 }

// pos is the reference's `num`/`fin`: a finite positive number, else 0.
func pos(v float64) float64 {
	if finite(v) && v > 0 {
		return v
	}
	return 0
}

var reJSDecimal = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)
var reJSRadix = regexp.MustCompile(`^0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)$`)

// jsTrim trims the characters String.prototype.trim removes.
func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
			return true
		}
		return r >= 0x2000 && r <= 0x200a
	})
}

// jsNumber is Number(s) for a string.
func jsNumber(s string) float64 {
	t := jsTrim(s)
	if t == "" {
		return 0
	}
	switch t {
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if reJSRadix.MatchString(t) {
		base := 16
		switch t[1] {
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		f := 0.0
		for _, c := range t[2:] {
			d, _ := strconv.ParseInt(string(c), base, 64)
			f = float64(f*float64(base)) + float64(d)
		}
		return f
	}
	if !reJSDecimal.MatchString(t) {
		return math.NaN()
	}
	f, err := strconv.ParseFloat(t, 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
			return f // ±Inf or 0, like JS
		}
		return math.NaN()
	}
	return f
}

// clampDays is the days parameter rule of activity()/daily(): nil/blank string = default, else Number(), NaN =
// default, then floor and clamp to 1..90.
func clampDays(days any, def int) int {
	var dn float64
	switch v := days.(type) {
	case nil:
		dn = math.NaN()
	case string:
		if jsTrim(v) == "" {
			dn = math.NaN()
		} else {
			dn = jsNumber(v)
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
		dn = jsNumber(string(v))
	default:
		dn = math.NaN()
	}
	if math.IsNaN(dn) {
		return def
	}
	return int(math.Min(90, math.Max(1, math.Floor(dn))))
}

// ---------------------------------------------------------------- strings

// jsLess is the JS `a < b` on strings (UTF-16 code unit order).
func jsLess(a, b string) bool {
	if isASCII(a) && isASCII(b) {
		return a < b
	}
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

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

// arrayIndex reports whether k is a canonical array index (JS orders those first, ascending).
func arrayIndex(k string) (uint64, bool) {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	if err != nil || n >= 1<<32-1 {
		return 0, false
	}
	return n, true
}

func jsKeyOrder(keys []string) []string {
	var ints []string
	var rest []string
	for _, k := range keys {
		if _, ok := arrayIndex(k); ok {
			ints = append(ints, k)
		} else {
			rest = append(rest, k)
		}
	}
	if len(ints) == 0 {
		return keys
	}
	sort.Slice(ints, func(i, j int) bool { a, _ := arrayIndex(ints[i]); b, _ := arrayIndex(ints[j]); return a < b })
	return append(ints, rest...)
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
			o.keys = jsKeyOrder(o.keys)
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
		keys = jsKeyOrder(keys)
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

// numOf is (value, true) when v is a JS number (typeof 'number'), NaN/Inf included.
func numOf(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case int32:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	}
	return 0, false
}

// isFiniteNum is Number.isFinite(v).
func isFiniteNum(v any) (float64, bool) {
	f, ok := numOf(v)
	if !ok || !finite(f) {
		return 0, false
	}
	return f, true
}

// fin is the archive's `fin`: a finite positive number, else 0.
func fin(v any) float64 {
	f, ok := isFiniteNum(v)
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
