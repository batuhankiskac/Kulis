package jsx

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"sort"
	"strconv"
)

// ParseJSONText is ParseJSON for the bytes of a file or a reply: a UTF-8 BOM (Notepad writes one) is not a syntax error.
func ParseJSONText(b []byte) (any, error) {
	var v any
	if err := ParseJSON(bytes.TrimPrefix(b, []byte("\uFEFF")), &v); err != nil {
		return nil, err
	}
	return v, nil
}

// ParseJSON decodes b like JSON.parse for a file the user edits: a number beyond float64 (1e999, Infinity in JS) is
// only a type error in Go. That one value becomes null and the rest is used, so it cannot switch off a whole config.
func ParseJSON(b []byte, v *any) error {
	err := json.Unmarshal(b, v)
	var te *json.UnmarshalTypeError
	if err == nil || !errors.As(err, &te) {
		return err
	}
	// What Unmarshal leaves in place of such a number depends on the Go version (nil or 0): decode again without floats.
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var x any
	if err := dec.Decode(&x); err != nil {
		return err
	}
	*v = numbers(x)
	return nil
}

func numbers(v any) any {
	switch x := v.(type) {
	case json.Number:
		f, _ := x.Float64()
		if math.IsInf(f, 0) {
			return nil
		}
		return f
	case map[string]any:
		for k, e := range x {
			x[k] = numbers(e)
		}
	case []any:
		for i, e := range x {
			x[i] = numbers(e)
		}
	}
	return v
}

// Stringify is JSON.stringify: no HTML escaping, no newline at the end, and a NaN or infinite number in a generic view is
// null. v is not changed.
func Stringify(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if enc.Encode(v) != nil {
		b.Reset()
		if err := enc.Encode(finiteOnly(v)); err != nil {
			return nil, err
		}
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// finiteOnly is a copy of v with NaN and infinite numbers as nil.
func finiteOnly(v any) any {
	switch x := v.(type) {
	case float64:
		return NumOrNull(x)
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[k] = finiteOnly(e)
		}
		return m
	case []any:
		l := make([]any, len(x))
		for i, e := range x {
			l[i] = finiteOnly(e)
		}
		return l
	case []float64:
		l := make([]any, len(x))
		for i, e := range x {
			l[i] = NumOrNull(e)
		}
		return l
	}
	return v
}

// ArrayIndex reports whether k is a canonical array index ("0".."4294967294").
func ArrayIndex(k string) (uint64, bool) {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	if err != nil || n >= 1<<32-1 {
		return 0, false
	}
	return n, true
}

// KeyLess is the order a JS object gives its keys, for a stable sort of keys in insertion order: array indexes first,
// ascending, then the rest as inserted.
func KeyLess(a, b string) bool {
	x, xok := ArrayIndex(a)
	y, yok := ArrayIndex(b)
	if xok && yok {
		return x < y
	}
	return xok && !yok
}

// SortKeys puts keys, given in insertion order, into Object.keys order in place.
func SortKeys(keys []string) {
	if !slices.ContainsFunc(keys, func(k string) bool { _, ok := ArrayIndex(k); return ok }) {
		return
	}
	sort.SliceStable(keys, func(i, j int) bool { return KeyLess(keys[i], keys[j]) })
}
