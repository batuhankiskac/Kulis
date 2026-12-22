package jsx

import (
	"reflect"
	"testing"
)

// R99-D3: what stands in for a number beyond float64 must not depend on the Go version (newer ones leave 0 behind).
func TestParseJSONHugeNumberIsNull(t *testing.T) {
	var v any
	if err := ParseJSON([]byte(`{"a":1e999,"b":[1,-1e400,{"c":1e999}],"d":5}`), &v); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"a": nil, "b": []any{1.0, nil, map[string]any{"c": nil}}, "d": 5.0}
	if !reflect.DeepEqual(v, want) {
		t.Fatalf("%#v", v)
	}
	for _, s := range []string{`{"a":1e999`, `{"a":1e999} x`, ``} {
		if ParseJSON([]byte(s), &v) == nil {
			t.Errorf("%q was accepted", s)
		}
	}
}
