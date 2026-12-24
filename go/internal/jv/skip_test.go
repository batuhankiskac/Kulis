package jv

import (
	"math/rand"
	"strings"
	"testing"
	"time"
)

func skipStringRef(b []byte, i int) int {
	for j := i + 1; j < len(b); j++ {
		if b[j] == '\\' {
			j++
		} else if b[j] == '"' {
			return j + 1
		}
	}
	return len(b)
}

func TestSkipStringMatchesReference(t *testing.T) {
	r := rand.New(rand.NewSource(3))
	alpha := []byte(`ab"\`)
	for n := 0; n < 200000; n++ {
		b := make([]byte, 1+r.Intn(20))
		b[0] = '"'
		for k := 1; k < len(b); k++ {
			b[k] = alpha[r.Intn(len(alpha))]
		}
		if got, want := skipString(b, 0), skipStringRef(b, 0); got != want {
			t.Fatalf("skipString(%q) = %d, want %d", b, got, want)
		}
	}
}

func TestSkipStringLinearOnEscapes(t *testing.T) {
	b := []byte(`"` + strings.Repeat(`x\n`, 1<<20) + `"`)
	start := time.Now()
	for k := 0; k < 5; k++ {
		if skipString(b, 0) != len(b) {
			t.Fatal("wrong end")
		}
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("too slow: %v", d)
	}
}

func TestValidLinearOnEscapes(t *testing.T) {
	b := []byte(`{"a":"` + strings.Repeat(`x\n\u00e9`, 1<<19) + `"}`)
	start := time.Now()
	if !Valid(b) {
		t.Fatal("should be valid")
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("too slow: %v", d)
	}
}
