// Package jv reads untrusted JSON the way the JS adapters read JSON.parse output: field by field, with
// JS type checks (typeof x === 'string', Number.isFinite, truthiness, String(x)) and without building a
// tree. A Raw is a sub-slice of the record line; nothing is copied until a string is asked for, so a large
// transcript line costs one scan per object that is actually looked at.
//
// Records come from the tailer as valid JSON; on malformed input every accessor degrades to "undefined".
package jv

import (
	"bytes"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"

	"kulis/internal/jsx"
)

// Raw is one JSON value (or nil = JS undefined / missing key).
type Raw []byte

// Kind is the JSON type of a Raw.
type Kind uint8

const (
	Undefined Kind = iota
	Null
	Bool
	Num
	Str
	Arr
	Obj
)

func skipWS(b []byte, i int) int {
	for i < len(b) && (b[i] == ' ' || b[i] == '\t' || b[i] == '\n' || b[i] == '\r') {
		i++
	}
	return i
}

// trim drops surrounding JSON whitespace.
func trim(b []byte) []byte {
	i := skipWS(b, 0)
	j := len(b)
	for j > i && (b[j-1] == ' ' || b[j-1] == '\t' || b[j-1] == '\n' || b[j-1] == '\r') {
		j--
	}
	return b[i:j]
}

// Of wraps a whole JSON document (surrounding whitespace allowed).
func Of(b []byte) Raw {
	t := trim(b)
	if len(t) == 0 {
		return nil
	}
	return Raw(t)
}

// Kind reports the JSON type.
func (r Raw) Kind() Kind {
	if len(r) == 0 {
		return Undefined
	}
	switch r[0] {
	case '"':
		return Str
	case '{':
		return Obj
	case '[':
		return Arr
	case 't', 'f':
		return Bool
	case 'n':
		return Null
	}
	return Num
}

// Defined is r !== undefined.
func (r Raw) Defined() bool { return len(r) > 0 }

// Nullish is r === null || r === undefined.
func (r Raw) Nullish() bool { k := r.Kind(); return k == Undefined || k == Null }

// IsObj is a plain object (not null, not an array).
func (r Raw) IsObj() bool { return r.Kind() == Obj }

// IsArr is Array.isArray(r).
func (r Raw) IsArr() bool { return r.Kind() == Arr }

// IsObjLike is `r && typeof r === 'object'` (objects and arrays).
func (r Raw) IsObjLike() bool { k := r.Kind(); return k == Obj || k == Arr }

// True is r === true.
func (r Raw) True() bool { return len(r) == 4 && string(r) == "true" }

// False is r === false.
func (r Raw) False() bool { return len(r) == 5 && string(r) == "false" }

// Str returns the string value when r is a JSON string.
func (r Raw) Str() (string, bool) {
	if r.Kind() != Str {
		return "", false
	}
	return decodeString(r), true
}

// S is the string value, or "" when r is not a string.
func (r Raw) S() string { s, _ := r.Str(); return s }

// NonEmpty is the value of a non-empty JSON string.
func (r Raw) NonEmpty() (string, bool) {
	s := r.S()
	return s, s != ""
}

// IsStr is typeof r === 'string'.
func (r Raw) IsStr() bool { return r.Kind() == Str }

func decodeString(r Raw) string {
	if len(r) < 2 {
		return ""
	}
	inner := r[1 : len(r)-1]
	fast := true
	for _, c := range inner {
		if c == '\\' || c < 0x20 {
			fast = false
			break
		}
	}
	if fast && utf8.Valid(inner) {
		return string(inner)
	}
	var s string
	if err := json.Unmarshal(r, &s); err != nil {
		return ""
	}
	return s
}

// Num returns the number value when r is a JSON number (may be ±Inf for 1e999, like JSON.parse).
func (r Raw) Num() (float64, bool) {
	if r.Kind() != Num {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(r), 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
			return f, true
		}
		return 0, false
	}
	return f, true
}

// Finite returns the number when r is a finite number (Number.isFinite).
func (r Raw) Finite() (float64, bool) {
	f, ok := r.Num()
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

// IsInteger is Number.isInteger(r).
func (r Raw) IsInteger() (int64, bool) {
	f, ok := r.Finite()
	if !ok || f != math.Trunc(f) {
		return 0, false
	}
	return int64(f), true
}

// Truthy is JS truthiness.
func (r Raw) Truthy() bool {
	switch r.Kind() {
	case Undefined, Null:
		return false
	case Bool:
		return r.True()
	case Str:
		return len(r) > 2
	case Num:
		f, ok := r.Num()
		return ok && f != 0 && !math.IsNaN(f)
	}
	return true
}

// skipValue returns the index just past the JSON value starting at b[i] (i at a non-space byte).
func skipValue(b []byte, i int) int {
	if i >= len(b) {
		return len(b)
	}
	switch b[i] {
	case '"':
		return skipString(b, i)
	case '{', '[':
		depth := 0
		for ; i < len(b); i++ {
			switch b[i] {
			case '"':
				i = skipString(b, i) - 1
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return i + 1
				}
			}
		}
		return len(b)
	}
	for i < len(b) {
		c := b[i]
		if c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\n' || c == '\r' {
			break
		}
		i++
	}
	return i
}

// skipString returns the index just past the closing quote of the string at b[i].
func skipString(b []byte, i int) int {
	j := i + 1
	q := -1 // absolute index of the next unexamined '"' at or after j
	for j < len(b) {
		if q < j {
			k := bytes.IndexByte(b[j:], '"')
			if k < 0 {
				return len(b)
			}
			q = j + k
		}
		bs := bytes.IndexByte(b[j:q], '\\')
		if bs < 0 {
			return q + 1
		}
		j += bs + 2 // skip the escape and the escaped byte (which may be the quote at q)
	}
	return len(b)
}

// Fields calls fn for each member of an object in source order (duplicates included); fn returns false to stop.
func (r Raw) Fields(fn func(key string, v Raw) bool) {
	if r.Kind() != Obj {
		return
	}
	b := r
	i := 1
	for {
		i = skipWS(b, i)
		if i >= len(b) || b[i] != '"' {
			return
		}
		ke := skipString(b, i)
		key := Raw(b[i:ke]).S()
		i = skipWS(b, ke)
		if i >= len(b) || b[i] != ':' {
			return
		}
		i = skipWS(b, i+1)
		ve := skipValue(b, i)
		if ve <= i {
			return
		}
		if !fn(key, Raw(b[i:ve])) {
			return
		}
		i = skipWS(b, ve)
		if i >= len(b) || b[i] != ',' {
			return
		}
		i++
	}
}

// keyIs compares a raw JSON key token (with quotes) to k without allocating in the common case.
func keyIs(tok []byte, k string) bool {
	if len(tok) == len(k)+2 {
		inner := tok[1 : len(tok)-1]
		if string(inner) == k {
			return true
		}
	}
	for _, c := range tok {
		if c == '\\' {
			return Raw(tok).S() == k
		}
	}
	return false
}

// Get is r[key] for an object (last duplicate wins, like JSON.parse); nil otherwise.
func (r Raw) Get(key string) Raw {
	if r.Kind() != Obj {
		return nil
	}
	var out Raw
	b := r
	i := 1
	for {
		i = skipWS(b, i)
		if i >= len(b) || b[i] != '"' {
			return out
		}
		ke := skipString(b, i)
		match := keyIs(b[i:ke], key)
		i = skipWS(b, ke)
		if i >= len(b) || b[i] != ':' {
			return out
		}
		i = skipWS(b, i+1)
		ve := skipValue(b, i)
		if ve <= i {
			return out
		}
		if match {
			out = Raw(b[i:ve])
		}
		i = skipWS(b, ve)
		if i >= len(b) || b[i] != ',' {
			return out
		}
		i++
	}
}

// Each calls fn for each array element; fn returns false to stop.
func (r Raw) Each(fn func(i int, v Raw) bool) {
	if r.Kind() != Arr {
		return
	}
	b := r
	i := skipWS(b, 1)
	if i < len(b) && b[i] == ']' {
		return
	}
	for n := 0; ; n++ {
		i = skipWS(b, i)
		if i >= len(b) {
			return
		}
		ve := skipValue(b, i)
		if ve <= i {
			return
		}
		if !fn(n, Raw(b[i:ve])) {
			return
		}
		i = skipWS(b, ve)
		if i >= len(b) || b[i] != ',' {
			return
		}
		i++
	}
}

// Len is the array length (0 for non-arrays).
func (r Raw) Len() int {
	n := 0
	r.Each(func(int, Raw) bool { n++; return true })
	return n
}

// Map is a parsed object with O(keys) lookups; values are sub-slices of the source.
type Map struct {
	keys []string
	vals []Raw
	ok   bool
}

// Obj parses the members of an object once (for records with many lookups). ok=false when not an object.
func (r Raw) Obj() Map {
	m := Map{ok: r.Kind() == Obj}
	if !m.ok {
		return m
	}
	m.keys = make([]string, 0, 16)
	m.vals = make([]Raw, 0, 16)
	r.Fields(func(k string, v Raw) bool {
		m.keys = append(m.keys, k)
		m.vals = append(m.vals, v)
		return true
	})
	return m
}

// OK reports whether the source was an object.
func (m Map) OK() bool { return m.ok }

// Get is m[key] (last duplicate wins).
func (m Map) Get(key string) Raw {
	for i := len(m.keys) - 1; i >= 0; i-- {
		if m.keys[i] == key {
			return m.vals[i]
		}
	}
	return nil
}

// JSString is String(r) (template-literal conversion) for a JSON value.
func (r Raw) JSString() string {
	switch r.Kind() {
	case Undefined:
		return "undefined"
	case Null:
		return "null"
	case Bool:
		if r.True() {
			return "true"
		}
		return "false"
	case Str:
		return r.S()
	case Num:
		f, _ := r.Num()
		return jsx.NumString(f)
	case Arr:
		return arrString(r)
	}
	return "[object Object]"
}

// arrString is String(array): nested arrays join with commas too, so the text is the scalars and commas of the
// whole tree without its brackets. One pass, however deep the nesting is.
func arrString(r Raw) string {
	var sb strings.Builder
	for i := 0; i < len(r); {
		switch r[i] {
		case '[', ']', ' ', '\t', '\n', '\r':
			i++
		case ',':
			sb.WriteByte(',')
			i++
		default:
			e := skipValue(r, i)
			if e <= i {
				return sb.String()
			}
			if v := r[i:e]; !v.Nullish() {
				sb.WriteString(v.JSString())
			}
			i = e
		}
	}
	return sb.String()
}

// ToNumber is JS Number(r).
func (r Raw) ToNumber() float64 {
	switch r.Kind() {
	case Undefined:
		return math.NaN()
	case Null:
		return 0
	case Bool:
		if r.True() {
			return 1
		}
		return 0
	case Num:
		f, _ := r.Num()
		return f
	case Str:
		return jsx.ToNumber(r.S())
	case Arr:
		return jsx.ToNumber(r.JSString())
	}
	return math.NaN()
}

// Decode returns a generic value: nil (null), bool, float64, string, []any, map[string]any. Undefined -> nil, false.
func (r Raw) Decode() (any, bool) {
	switch r.Kind() {
	case Undefined:
		return nil, false
	case Null:
		return nil, true
	case Bool:
		return r.True(), true
	case Num:
		f, _ := r.Num()
		return f, true
	case Str:
		return r.S(), true
	case Arr:
		out := []any{}
		r.Each(func(_ int, v Raw) bool {
			x, _ := v.Decode()
			out = append(out, x)
			return true
		})
		return out, true
	}
	m := map[string]any{}
	r.Fields(func(k string, v Raw) bool {
		x, _ := v.Decode()
		m[k] = x
		return true
	})
	return m, true
}
