package redact

import (
	"encoding/json"
	"os"
	"testing"
)

// unrot undoes the corpus encoding (rot13 on ASCII letters, rot5 on digits; see testdata/gen_corpus.mjs).
func unrot(s string) string {
	b := []byte(s)
	for i, c := range b {
		switch {
		case c >= '0' && c <= '9':
			b[i] = '0' + (c-'0'+5)%10
		case c >= 'A' && c <= 'Z':
			b[i] = 'A' + (c-'A'+13)%26
		case c >= 'a' && c <= 'z':
			b[i] = 'a' + (c-'a'+13)%26
		}
	}
	return string(b)
}

type corpusGroup struct {
	Fn         string      `json:"fn"`
	Home       string      `json:"home"`
	User       string      `json:"user"`
	ShowPaths  bool        `json:"showPaths"`
	MaxSnippet int         `json:"maxSnippet"`
	Max        int         `json:"max"`
	N          int         `json:"n"`
	More       bool        `json:"more"`
	Split      bool        `json:"split"`
	Rows       [][2]string `json:"rows"`
}

// TestCorpusParity replays input -> output pairs produced by the JS redactor (the reference).
func TestCorpusParity(t *testing.T) {
	raw, err := os.ReadFile("testdata/corpus.json")
	if err != nil {
		t.Fatal(err)
	}
	var groups []corpusGroup
	if err := json.Unmarshal(raw, &groups); err != nil {
		t.Fatal(err)
	}
	total, bad := 0, 0
	for _, g := range groups {
		r := NewMax(g.Home, g.User, g.ShowPaths, g.MaxSnippet)
		for _, row := range g.Rows {
			in, want := unrot(row[0]), unrot(row[1])
			var got string
			switch g.Fn {
			case "scrub":
				got = ScrubSecretText(in)
			case "cut":
				got = CutText(in, g.N, CutOpts{More: g.More, Split: g.Split})
			case "path":
				got = r.Path(in)
			case "str":
				if g.Max < 0 {
					got = r.Str(in)
				} else {
					got = r.StrN(in, g.Max)
				}
			}
			total++
			if got != want {
				bad++
				if bad <= 40 {
					t.Errorf("%s(%q) [n=%d max=%d more=%v split=%v home=%q user=%q]\n got %q\nwant %q", g.Fn, in, g.N, g.Max, g.More, g.Split, g.Home, g.User, got, want)
				}
			}
		}
	}
	t.Logf("%d corpus cases", total)
	if total < 10000 {
		t.Fatalf("corpus too small: %d", total)
	}
	if bad > 0 {
		t.Errorf("%d/%d corpus cases differ from the JS reference", bad, total)
	}
}
