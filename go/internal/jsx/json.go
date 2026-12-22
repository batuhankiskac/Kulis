package jsx

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
)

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
