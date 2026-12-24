package jv

import (
	"strings"
	"testing"
	"time"
)

// String([...]) joins nested arrays with commas; a deeply nested value must cost one pass, not one per level
// (a hostile record with 9000 brackets around 1 MB stalled the scan for ten seconds).
func TestJSStringNestedArrays(t *testing.T) {
	for in, want := range map[string]string{
		`[]`:     "",
		`[[],1]`: ",1",
		`[1,[2,[3,null],[]],"a,]b",{"x":[1,2]}, true ]`: "1,2,3,,,a,]b,[object Object],true",
		`[null]`:                          "",
		`[ [ null , null ] , -0, 1e999 ]`: ",,0,Infinity",
		`["\u0061\"",{}]`:                 `a",[object Object]`,
	} {
		if got := Raw(in).JSString(); got != want {
			t.Errorf("String(%s) = %q, want %q", in, got, want)
		}
	}
	deep := strings.Repeat("[", 9000) + strings.TrimSuffix(strings.Repeat("1,", 1<<19), ",") + strings.Repeat("]", 9000)
	t0 := time.Now()
	if got := Raw(deep).JSString(); len(got) != 1<<20-1 {
		t.Fatalf("len %d", len(got))
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("nested array took %v", d)
	}
}
