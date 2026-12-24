package vault

// Differential tests against outputs recorded from the original JS implementation (testdata/golden.json; frozen).

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/nfc"
)

type golden struct {
	Norm []struct {
		S, NFC, NFD, NFKC, Fold, Lower string
	} `json:"norm"`
	Frontmatter []struct {
		S    string `json:"s"`
		Data any    `json:"data"`
	} `json:"frontmatter"`
	Links []struct {
		S     string `json:"s"`
		Links any    `json:"links"`
	} `json:"links"`
	Resolve []struct {
		T, F, K string
		R       *string
	} `json:"resolve"`
	Query []struct {
		Q     string   `json:"q"`
		Terms []string `json:"terms"`
	} `json:"query"`
	Ranges []struct {
		T     string   `json:"t"`
		Terms []string `json:"terms"`
		R     any      `json:"r"`
	} `json:"ranges"`
	Snippets []struct {
		T     string   `json:"t"`
		At    int      `json:"at"`
		Terms []string `json:"terms"`
		R     struct {
			Snippet string `json:"snippet"`
			Ranges  any    `json:"ranges"`
		} `json:"r"`
	} `json:"snippets"`
	Search []struct {
		Q     string  `json:"q"`
		Limit float64 `json:"limit"`
		R     any     `json:"r"`
	} `json:"search"`
	Demo struct {
		Status, Index, StatusHidden, IndexHidden any
		Notes                                    map[string]any
		Search                                   map[string]struct{ Open, Hidden any }
	} `json:"demo"`
	Real struct {
		Files  map[string]json.RawMessage `json:"files"`
		Routes map[string]struct {
			Status  int               `json:"status"`
			Headers map[string]string `json:"headers"`
			Body    any               `json:"body"`
		} `json:"routes"`
	} `json:"real"`
}

func loadGolden(t *testing.T) *golden {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "golden.json"))
	if err != nil {
		t.Fatal(err)
	}
	var g golden
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	return &g
}

// norm round-trips v through JSON so Go values compare with decoded golden values.
func norm(v any) any {
	b := mustJSON(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func same(t *testing.T, what string, got, want any) {
	t.Helper()
	g, w := norm(got), norm(want)
	if !reflect.DeepEqual(g, w) {
		t.Errorf("%s:\n got  %s\n want %s", what, mustJSON(g), mustJSON(w))
	}
}

func fmEntries(f *FM) any {
	if f == nil {
		return nil
	}
	out := []any{}
	for _, k := range f.Keys() {
		out = append(out, []any{k, f.vals[k]})
	}
	return out
}

func TestGoldenNormalization(t *testing.T) {
	g := loadGolden(t)
	for _, c := range g.Norm {
		if nfcJS(c.S) != c.NFC || nfc.NFD(c.S) != c.NFD || nfc.NFKC(c.S) != c.NFKC {
			t.Errorf("%q: nfc %q/%q nfd %q/%q nfkc %q/%q", c.S, nfcJS(c.S), c.NFC, nfc.NFD(c.S), c.NFD, nfc.NFKC(c.S), c.NFKC)
		}
		if FoldText(c.S) != c.Fold || jsx.Lower(c.S) != c.Lower {
			t.Errorf("%q: fold %q/%q lower %q/%q", c.S, FoldText(c.S), c.Fold, jsx.Lower(c.S), c.Lower)
		}
	}
}

func TestGoldenFrontmatter(t *testing.T) {
	g := loadGolden(t)
	for _, c := range g.Frontmatter {
		same(t, fmt.Sprintf("parseFrontmatter(%q)", c.S), fmEntries(ParseFrontmatter(c.S)), c.Data)
	}
}

func TestGoldenLinks(t *testing.T) {
	g := loadGolden(t)
	for _, c := range g.Links {
		got := ExtractLinks(c.S)
		if got == nil {
			got = []Link{}
		}
		same(t, fmt.Sprintf("extractLinks(%q)", c.S), got, c.Links)
	}
	cat := BuildCatalog([]CatalogItem{{Rel: "docs/Guide.md"}, {Rel: "a/b/Guide.md"}, {Rel: "a/Dup.md"}, {Rel: "b/Dup.md"},
		{Rel: "people/Alice.md", Aliases: []string{"nick", "Project Phoenix"}}, {Rel: "unicode/Ünï.md"}, {Rel: "folder/note.md"},
		{Rel: "dir/other.md"}, {Rel: "top.md"}, {Rel: "assets/pic.png"}, {Rel: "deep/er/Topic.md"}, {Rel: "one/Topic.md"}, {Rel: "x.markdown"}}, nil)
	for _, c := range g.Resolve {
		want := ""
		if c.R != nil {
			want = *c.R
		}
		if got := ResolveLink(c.T, c.F, cat, c.K); got != want {
			t.Errorf("resolveLink(%q, %q, %q) = %q, want %q", c.T, c.F, c.K, got, want)
		}
	}
}

func TestGoldenSearch(t *testing.T) {
	g := loadGolden(t)
	for _, c := range g.Query {
		got := ParseQuery(c.Q)
		if got == nil {
			got = []string{}
		}
		same(t, fmt.Sprintf("parseQuery(%q)", c.Q), got, c.Terms)
	}
	for _, c := range g.Ranges {
		same(t, fmt.Sprintf("rangesIn(%q)", c.T), RangesIn(c.T, c.Terms), c.R)
	}
	for _, c := range g.Snippets {
		s := MakeSnippet(c.T, c.At, c.Terms, SnippetChars)
		same(t, fmt.Sprintf("makeSnippet(%.40q, %d)", c.T, c.At), map[string]any{"snippet": s.Snippet, "ranges": s.Ranges}, c.R)
	}
	notes := []SearchNote{
		{ID: "a.md", Title: "Garden", Text: "tomato and basil", Fold: "tomato and basil", HasBody: true, MtimeMs: 1},
		{ID: "b.md", Title: "Tomato soup", Text: "basil on top", Fold: "basil on top", HasBody: true, MtimeMs: 2},
		{ID: "c.md", Title: "Other", Text: "tomato tomato tomato", Fold: "tomato tomato tomato", HasBody: true, MtimeMs: 3},
		{ID: "big.md", Title: "Big", MtimeMs: 4},
		{ID: "d/İz.md", Title: "İz", Text: "ΟΔΟΣ οδος 日本", Fold: FoldText("ΟΔΟΣ οδος 日本"), HasBody: true, MtimeMs: 4},
	}
	for _, c := range g.Search {
		lim := int(c.Limit)
		if c.Limit > 1e6 {
			lim = 1 << 30
		}
		r := SearchNotes(notes, c.Q, lim)
		same(t, "searchNotes "+c.Q, map[string]any{"results": r.Results, "total": r.Total, "truncated": r.Truncated}, c.R)
	}
}

func mustMap(t *testing.T) func(map[string]any, error) map[string]any {
	return func(m map[string]any, err error) map[string]any {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
}

func TestGoldenDemoVault(t *testing.T) {
	g := loadGolden(t)
	v := New(Options{Root: DemoVaultRoot, FS: DemoVaultFS()})
	vh := New(Options{Root: DemoVaultRoot, FS: DemoVaultFS(), HidePrivate: true})
	mm := mustMap(t)
	same(t, "status", mm(v.Status()), g.Demo.Status)
	same(t, "index", mm(v.Index()), g.Demo.Index)
	same(t, "status hidden", mm(vh.Status()), g.Demo.StatusHidden)
	same(t, "index hidden", mm(vh.Index()), g.Demo.IndexHidden)
	for id, want := range g.Demo.Notes {
		n := mm(v.Note(id))
		delete(n, "resolved") // added after the golden was recorded; TestNoteResolvedLinks covers it
		same(t, "note "+id, n, want)
	}
	for q, want := range g.Demo.Search {
		same(t, "search "+q, mm(v.Search(q, 0)), want.Open)
		same(t, "search hidden "+q, mm(vh.Search(q, 0)), want.Hidden)
	}
}

func stripTimes(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, e := range x {
			if k == "m" || k == "c" {
				continue
			}
			out[k] = stripTimes(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = stripTimes(e)
		}
		return out
	}
	return v
}

func TestGoldenRealVaultRoutes(t *testing.T) {
	g := loadGolden(t)
	root := filepath.Join(t.TempDir(), "myvault")
	for rel, raw := range g.Real.Files {
		var data []byte
		var s string
		var list []byte
		var fill struct{ Fill, N int }
		switch {
		case json.Unmarshal(raw, &s) == nil:
			data = []byte(s)
		case json.Unmarshal(raw, &fill) == nil && fill.N > 0:
			data = []byte(strings.Repeat(string(rune(fill.Fill)), fill.N))
		default:
			var nums []int
			_ = json.Unmarshal(raw, &nums)
			for _, n := range nums {
				list = append(list, byte(n))
			}
			data = list
		}
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Search ties are broken by mtime (newest first): stamp the files in the generator's write order so the test
	// does not depend on how fast they were written.
	order := []string{"a.md", "b.md", "sub/c.md", "Klasör/ç.md", "Zeta/z.md", "alpha/l.md", "Émile/e.md", "🌱 x/s.md",
		"1 num/n.md", "img.png", "big.md"}
	base := time.Now().Add(-time.Hour)
	for i, rel := range order {
		at := base.Add(time.Duration(i) * time.Second)
		_ = os.Chtimes(filepath.Join(root, filepath.FromSlash(rel)), at, at)
	}
	real, _ := filepath.EvalSymlinks(root)
	for _, hide := range []bool{false, true} {
		routes := Routes(New(Options{Root: real, HidePrivate: hide}), RouteOptions{Writers: func([]string) []any { return []any{map[string]any{"id": "s1", "n": 1}} }})
		for key, want := range g.Real.Routes {
			if !strings.HasPrefix(key, fmt.Sprint(hide)+":") {
				continue
			}
			u, _ := url.Parse("http://127.0.0.1:1" + strings.SplitN(key, ":", 2)[1])
			res, err := routes[u.Path](u.Query())
			if err != nil || res == nil {
				t.Fatalf("%s: %v", key, err)
			}
			if res.Status != want.Status {
				t.Errorf("%s: status %d want %d", key, res.Status, want.Status)
			}
			same(t, key+" headers", res.Headers, want.Headers)
			var body any
			if strings.HasPrefix(res.Headers["Content-Type"], "application/json") {
				_ = json.Unmarshal(res.Body, &body)
				body = stripTimes(body)
				// The golden data predates `resolved`; TestNoteResolvedLinks asserts it.
				if m, ok := body.(map[string]any); ok && strings.Contains(key, "/api/vault/note?") {
					delete(m, "resolved")
				}
			} else {
				nums := []any{}
				for _, b := range res.Body {
					nums = append(nums, int(b))
				}
				body = nums
			}
			same(t, key+" body", body, want.Body)
		}
	}
}

func mustJSON(v any) []byte { b, _ := jsx.Stringify(v); return b }
