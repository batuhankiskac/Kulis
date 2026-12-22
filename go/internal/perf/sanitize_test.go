package perf

import (
	"strings"
	"testing"
	"unicode/utf16"
)

// Port of the sanitizeError parts of the original JS test perf, plus outputs taken from the JS implementation.

func ip(v int) *int { return &v }

func u16len(s string) int { return len(utf16.Encode([]rune(s))) }

func TestSanitizeErrorHTML(t *testing.T) {
	cases := []struct {
		in     string
		status *int
		want   string
	}{
		{"<html><body>Bad gateway</body></html>", ip(530), "HTML error page (status 530)"},
		{"<!DOCTYPE html><title>x</title>", ip(502), "HTML error page (status 502)"},
		{"Upstream said: <HTML lang=en> oops", ip(503), "HTML error page (status 503)"},
		{"x <!doctype html> y", ip(520), "HTML error page (status 520)"},
		{"<div>nope</div>", ip(500), "HTML error page (status 500)"},
		{"<html></html>", nil, "HTML error page"},
		{"<!DOCTYPE html>", nil, "HTML error page"},
		{"<<<<x", ip(500), "HTML error page (status 500)"},
	}
	for _, c := range cases {
		if got := SanitizeError(c.in, c.status); got != c.want {
			t.Errorf("%q -> %q, want %q", c.in, got, c.want)
		}
	}
}

func TestSanitizeErrorText(t *testing.T) {
	if got := SanitizeError("Rate   limit\n\nexceeded   for  model", ip(429)); got != "Rate limit exceeded for model" {
		t.Fatal(got)
	}
	if got := SanitizeError(strings.Repeat("x", 500), nil); u16len(got) > 120 {
		t.Fatal(got)
	}
	if got := SanitizeError("failed <b>badly</b> now", nil); strings.Contains(got, "<") {
		t.Fatal(got)
	}
	if SanitizeError("", nil) != "" || SanitizeError(" \n ", nil) != "" {
		t.Fatal("empty input must be null")
	}
	// Outputs of the JS sanitizeError.
	for in, want := range map[string]string{
		"  a\u00a0\u00a0b  ":            "a b",
		strings.Repeat("😀", 130):        strings.Repeat("😀", 59) + "…",
		strings.Repeat("x", 118) + "😀😀": strings.Repeat("x", 118) + "…",
		"a <b c> d < e > f":             "a d f",
		"tab\tsep\u2028line":            "tab sep line",
		"p\u0085q":                      "p\u0085q",
	} {
		if got := SanitizeError(in, ip(500)); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}

func TestSanitizeErrorProperty(t *testing.T) {
	pieces := []string{"<", ">", "a<b", "<script>x</script>", "text", "  ", "\n", "<html", "ok 5 < 6", strings.Repeat("x", 200)}
	seed := 7
	rnd := func() float64 { seed = (seed*1103515245 + 12345) & 0x7fffffff; return float64(seed) / 0x7fffffff }
	for i := 0; i < 300; i++ {
		s := ""
		for k := 0; k < 1+int(rnd()*6); k++ {
			s += pieces[int(rnd()*float64(len(pieces)))]
		}
		r := SanitizeError(s, ip(500))
		if strings.Contains(r, "<") || u16len(r) > 120 {
			t.Fatalf("%q -> %q", s, r)
		}
	}
}

func TestSanitizeErrorRedacts(t *testing.T) {
	r := SanitizeError("auth failed with key sk"+"-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF", ip(401))
	if strings.Contains(r, "abcdefghijklmnopqrstuvwxyz0123456789") {
		t.Fatal(r)
	}
}
