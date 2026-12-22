package hidden

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
)

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func decode(s string) any {
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		panic(err)
	}
	return v
}

func enc(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func keys(m any) []string {
	var out []string
	for k := range m.(map[string]any) {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestNormalize(t *testing.T) {
	raw := map[string]any{
		"projects": []any{"  SecretRepo  ", "secretrepo", 42.0, "", "Other"},
		"paths":    []any{"/work/me/Private/", "/work/me/Private", "relative/path", "", "/tmp/bad\x00path", `C:\Work\Repo\`},
	}
	c, w := NormalizeConfig(raw)
	eq(t, c.Projects, []string{"SecretRepo", "Other"})
	eq(t, c.Paths, []string{"/work/me/Private", "C:/Work/Repo"})
	if len(w) < 3 {
		t.Fatal(w)
	}
	j := strings.Join(w, " | ")
	if strings.Contains(j, "/work/me") || strings.Contains(j, "relative") || strings.Contains(j, `C:\`) {
		t.Fatal(j)
	}
	a, _ := NormalizeConfig([]any{"A", "a", "B"})
	eq(t, a.Projects, []string{"A", "B"})
	n, _ := NormalizeConfig(map[string]any{"projects": nil, "paths": nil})
	eq(t, n, emptyConfig())
	n2, _ := NormalizeConfig(nil)
	eq(t, n2, emptyConfig())
	fj, _ := NormalizeConfig("\uFEFF" + `{"projects":["JsonRepo"],"paths":["/x/y/../z/"]}`)
	eq(t, fj, Config{Projects: []string{"JsonRepo"}, Paths: []string{"/x/z"}})
	bad, bw := NormalizeConfig("{nope")
	eq(t, bad, emptyConfig())
	if !strings.Contains(bw[0], "not valid JSON") {
		t.Fatal(bw)
	}
	sc, sw := NormalizeConfig(map[string]any{"projects": "x", "paths": "y"})
	eq(t, sc, emptyConfig())
	eq(t, len(sw), 2)
	ao, aw := NormalizeConfig(map[string]any{"projects": map[string]any{"a": 1.0}})
	eq(t, ao.Projects, []string{})
	if !strings.Contains(strings.Join(aw, "|"), "projects must be an array") {
		t.Fatal(aw)
	}
}

func TestCaps(t *testing.T) {
	var projects, paths []any
	for i := 0; i < 105; i++ {
		projects = append(projects, "proj"+strconv.Itoa(i))
	}
	for i := 0; i < 55; i++ {
		paths = append(paths, "/abs/path/"+strconv.Itoa(i))
	}
	c, w := NormalizeConfig(map[string]any{"projects": projects, "paths": paths})
	eq(t, len(c.Projects), 100)
	eq(t, len(c.Paths), 50)
	j := strings.Join(w, "|")
	if !strings.Contains(j, "capped at 100") || !strings.Contains(j, "capped at 50") {
		t.Fatal(j)
	}
	cl, _ := NormalizeConfig(map[string]any{"projects": []any{strings.Repeat("p", 500)}, "paths": []any{"/a/" + strings.Repeat("b", 500)}})
	eq(t, len(cl.Projects[0]), 120)
	eq(t, len(cl.Paths[0]), 300)
	root, _ := NormalizeConfig(map[string]any{"paths": []any{"/", "/"}})
	eq(t, root.Paths, []string{"/"})
}

func TestLoad(t *testing.T) {
	dir := t.TempDir()
	m := LoadConfig(LoadOptions{OverridePath: filepath.Join(dir, "missing.json")})
	eq(t, m.Config, emptyConfig())
	eq(t, m.Warnings, []string{})
	eq(t, m.Error, "")
	file := filepath.Join(dir, "hidden.json")
	_ = os.WriteFile(file, []byte(`{"projects":["Repo"],"paths":["/abs/secret"]}`), 0o600)
	l := LoadConfig(LoadOptions{OverridePath: file})
	eq(t, l.Error, "")
	eq(t, l.Config, Config{Projects: []string{"Repo"}, Paths: []string{"/abs/secret"}})
	_ = os.WriteFile(file, []byte("\uFEFF[\"TopArray\"]"), 0o600)
	eq(t, LoadConfig(LoadOptions{OverridePath: file}).Config.Projects, []string{"TopArray"})
	home := filepath.Join(dir, ".config", "kulis")
	_ = os.MkdirAll(home, 0o700)
	_ = os.WriteFile(filepath.Join(home, "hidden.json"), []byte(`{"projects":["HomeRepo"]}`), 0o600)
	eq(t, LoadConfig(LoadOptions{Home: dir}).Config.Projects, []string{"HomeRepo"})
}

func TestLoadRejects(t *testing.T) {
	dir := t.TempDir()
	real := filepath.Join(dir, "real.json")
	_ = os.WriteFile(real, []byte(`{"projects":["Real"]}`), 0o600)
	link := filepath.Join(dir, "link.json")
	if os.Symlink(real, link) == nil {
		s := LoadConfig(LoadOptions{OverridePath: link})
		if s.Error == "" || strings.Contains(strings.Join(s.Warnings, " "), dir) {
			t.Fatal(s)
		}
		eq(t, s.Config, emptyConfig())
	}
	d := LoadConfig(LoadOptions{OverridePath: dir})
	if d.Error == "" {
		t.Fatal("dir accepted")
	}
	big := filepath.Join(dir, "big.json")
	_ = os.WriteFile(big, []byte(`{"projects":["`+strings.Repeat("a", 70*1024)+`"]}`), 0o600)
	if e := LoadConfig(LoadOptions{OverridePath: big}).Error; !strings.Contains(e, "exceeds") {
		t.Fatal(e)
	}
	bad := filepath.Join(dir, "bad.json")
	_ = os.WriteFile(bad, []byte("{oops"), 0o600)
	b := LoadConfig(LoadOptions{OverridePath: bad})
	if !strings.Contains(b.Error, "not valid JSON") || strings.Contains(strings.Join(b.Warnings, " "), dir) {
		t.Fatal(b)
	}
	scalar := filepath.Join(dir, "scalar.json")
	_ = os.WriteFile(scalar, []byte(`"text"`), 0o600)
	if e := LoadConfig(LoadOptions{OverridePath: scalar}).Error; !strings.Contains(e, "JSON object or array") {
		t.Fatal(e)
	}
	entries := filepath.Join(dir, "entries.json")
	_ = os.WriteFile(entries, []byte(`{"projects":[5,"Good"],"paths":["rel"]}`), 0o600)
	en := LoadConfig(LoadOptions{OverridePath: entries})
	eq(t, en.Error, "")
	eq(t, en.Config.Projects, []string{"Good"})
	if len(en.Warnings) < 2 {
		t.Fatal(en.Warnings)
	}
}

func TestFilter(t *testing.T) {
	f := NewFilter(map[string]any{"projects": []any{"SecretRepo"}, "paths": []any{"/work/me/Private", `C:\Work\Private`}})
	eq(t, f.HiddenCount, 3)
	for name, want := range map[string]bool{"secretrepo": true, "  SECRETREPO  ": true, "SecretRepo#abcdef": true, "nested/SecretRepo": true, "Visible": false, "": false} {
		eq(t, f.IsHiddenProject(name), want, name)
	}
	for cwd, want := range map[string]bool{
		"/work/me/Private": true, "/work/me/private/sub/dir": true, "/work/me/Private/": true, "/work/me/Private2": false,
		"/work/me/Publication": false, "C:/Work/Private/sub": true, `c:\work\private`: true, "C:/Work/Privateish": false,
		"/somewhere/SecretRepo": true, "relative/SecretRepo": false, "": false,
	} {
		eq(t, f.IsHiddenCwd(cwd), want, cwd)
	}
	root := NewFilter(map[string]any{"paths": []any{"/"}})
	eq(t, root.IsHiddenCwd("/anything/here"), true)
	eq(t, root.IsHiddenCwd("relative"), false)
	none := NewFilter(nil)
	eq(t, none.HiddenCount, 0)
	eq(t, none.IsHiddenProject("anything"), false)
	eq(t, none.IsHiddenCwd("/anything"), false)
	// A normalized Config works as input too.
	c, _ := NormalizeConfig(map[string]any{"projects": []any{"x"}})
	eq(t, NewFilter(c).IsHiddenProject("X"), true)
	var nilF *Filter
	eq(t, nilF.IsHiddenProject("x"), false)
}

const archiveJSON = `{
  "tz": -180,
  "days": {
    "2026-05-10": {
      "claude": {"calls": 5, "tokens": 650, "roots": 2, "agents": 3,
        "buckets": [[9, "anthropic", "m1", "Visible", 100, 10, 20, 5, 0.1, 0.2, 2], [10, "anthropic", "m2", "SecretRepo", 300, 40, 10, 0, 0.5, 0.6, 3]],
        "bp": [2, 2]},
      "omp": {"calls": 1, "tokens": 50, "roots": 1, "agents": 1, "buckets": [[11, "openai", "m3", "secretrepo", 50, 0, 0, 0, 0, 0, 1]]}
    },
    "2026-05-11": {
      "claude": {"calls": 2, "tokens": 80, "roots": 1, "agents": 2, "buckets": [[8, "anthropic", "m1", "Visible", 60, 20, 0, 0, 0.2, 0.2, 2]], "bp": [2]}
    },
    "2026-05-12": {"claude": {"buckets": "not-an-array", "calls": 0, "tokens": 0, "roots": 0, "agents": 0}}
  },
  "models": {
    "2026-05-10": {"claude|anthropic|m1": {"n": 2, "i": 100, "o": 10, "cr": 20, "cw": 5}, "claude|anthropic|m2": {"n": 3, "i": 300, "o": 40, "cr": 10}},
    "2026-05-11": {"claude|anthropic|m1": {"n": 2, "i": 60, "o": 20}}
  },
  "projects": {
    "2026-05-10": {
      "claude|Visible#123456|main": {"pk": "Visible#123456", "br": "main", "nm": "Visible", "t": 135, "u": 0.1, "pc": 2, "uc": 0, "s": 1, "a": 10, "lt": 100},
      "claude|SecretRepo#abcdef|main": {"pk": "SecretRepo#abcdef", "br": "main", "nm": "SecretRepo", "t": 350, "u": 0.5, "pc": 3, "uc": 0, "s": 1, "a": 10, "lt": 120}
    },
    "2026-05-11": {"claude|Visible#123456|main": {"pk": "Visible#123456", "br": "main", "nm": "Visible", "t": 80, "u": 0.2, "pc": 2, "uc": 0, "s": 1, "a": 5, "lt": 110}}
  },
  "records": {
    "longestSession": {"id": "s1", "harness": "claude", "project": "Visible", "durationMs": 1000},
    "bestCacheHit": {"key": "k", "model": "m", "harness": "claude", "project": "SecretRepo", "rate": 0.9},
    "mostTokensDay": {"day": "2026-05-10", "tokens": 999},
    "streakBest": 4
  }
}`

func g(v any, path ...string) any {
	for _, p := range path {
		m, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = m[p]
	}
	return v
}

func TestFilterArchivedStats(t *testing.T) {
	archive := decode(archiveJSON)
	orig := enc(archive)
	out := FilterArchivedStats(archive, NewFilter(map[string]any{"projects": []any{"SecretRepo"}}))
	eq(t, enc(archive), orig, "input mutated")
	eq(t, out["tz"], -180.0)
	day10 := g(out, "days", "2026-05-10")
	eq(t, keys(day10), []string{"claude"})
	cell := g(day10, "claude").(map[string]any)
	eq(t, len(cell["buckets"].([]any)), 1)
	eq(t, cell["buckets"].([]any)[0].([]any)[3], "Visible")
	eq(t, cell["calls"], 2.0)
	eq(t, cell["tokens"], 135.0)
	eq(t, cell["bp"], []any{2.0})
	eq(t, cell["roots"], 2.0)
	eq(t, g(out, "days", "2026-05-11", "claude", "calls"), 2.0)
	eq(t, g(out, "days", "2026-05-11", "claude", "tokens"), 80.0)
	eq(t, g(out, "days", "2026-05-11", "claude", "buckets").([]any)[0], []any{8.0, "anthropic", "m1", "Visible", 60.0, 20.0, 0.0, 0.0, 0.2, 0.2, 2.0})
	eq(t, g(out, "days", "2026-05-12"), nil)
	eq(t, g(out, "models", "2026-05-10"), nil)
	eq(t, g(out, "models", "2026-05-11"), map[string]any{"claude|anthropic|m1": map[string]any{"n": 2.0, "i": 60.0, "o": 20.0}})
	eq(t, keys(g(out, "projects", "2026-05-10")), []string{"claude|Visible#123456|main"})
	eq(t, keys(g(out, "projects", "2026-05-11")), []string{"claude|Visible#123456|main"})
	eq(t, g(out, "records", "longestSession"), g(archive, "records", "longestSession"))
	eq(t, g(out, "records", "bestCacheHit"), nil)
	eq(t, g(out, "records", "mostTokensDay"), g(archive, "records", "mostTokensDay"))
	eq(t, g(out, "records", "streakBest"), 4.0)
	g(out, "models", "2026-05-11", "claude|anthropic|m1").(map[string]any)["n"] = 999.0
	g(out, "days", "2026-05-11", "claude", "buckets").([]any)[0].([]any)[0] = 99.0
	eq(t, g(archive, "models", "2026-05-11", "claude|anthropic|m1", "n"), 2.0)
	eq(t, g(archive, "days", "2026-05-11", "claude", "buckets").([]any)[0].([]any)[0], 8.0)
}

type panicky struct{}

func (panicky) IsHiddenProject(string) bool     { panic("x") }
func (panicky) IsHiddenCwd(string) bool         { panic("x") }
func (panicky) IsHiddenArchiveName(string) bool { panic("x") }

func TestFilterArchivedStatsMalformed(t *testing.T) {
	f := NewFilter(map[string]any{"projects": []any{"Hidden"}})
	empty := FilterArchivedStats(nil, f)
	for _, k := range []string{"days", "models", "projects", "records"} {
		eq(t, empty[k], map[string]any{}, k)
	}
	_ = FilterArchivedStats("nope", f)
	mal := decode(`{"days": {"bad": 5, "2026-01-01": {"claude": {"buckets": [null, "x", [1, 2], [2, "p", "m", "Hidden", 1, 1, 1, 1, 0, 0, 1]], "bp": [1, "z", 0, 0]}}},
	  "models": [], "projects": "nope", "records": 7}`)
	out := FilterArchivedStats(mal, f)
	for _, k := range []string{"days", "models", "projects", "records"} {
		eq(t, out[k], map[string]any{}, k)
	}
	only := decode(`{"days": {"2026-01-02": {"claude": {"calls": 1, "tokens": 10, "roots": 1, "agents": 1, "buckets": [[3, "p", "m", "Hidden", 10, 0, 0, 0, 0, 0, 1]]}}}}`)
	eq(t, FilterArchivedStats(only, f)["days"], map[string]any{})
	byPk := decode(`{"projects": {"2026-01-03": {"claude|Hidden#123456|main": {"pk": "Hidden#123456"}, "claude|Shown#123456|main": {"pk": "Shown#123456", "nm": "Shown"}}},
	  "models": {"2026-01-03": {"claude|p|m": {"n": 1}}}}`)
	pk := FilterArchivedStats(byPk, f)
	eq(t, keys(g(pk, "projects", "2026-01-03")), []string{"claude|Shown#123456|main"})
	eq(t, g(pk, "models", "2026-01-03"), nil)
	_ = FilterArchivedStats(map[string]any{"days": map[string]any{}}, panicky{})
	_ = FilterArchivedStats(decode(archiveJSON), panicky{})
	_ = FilterArchivedStats(decode(archiveJSON), nil)
}

func TestFilterSessionArchive(t *testing.T) {
	list := decode(`[
	  {"h": "aaaaaaaaaaaa", "ts": 1, "end": 2, "harness": "claude", "model": "m1", "project": "SecretRepo", "tokens": 10},
	  {"h": "bbbbbbbbbbbb", "ts": 3, "end": 4, "harness": "claude", "model": "m1", "project": "Visible", "tokens": 20},
	  {"h": "cccccccccccc", "ts": 5, "end": 6, "harness": "omp", "model": "m2", "project": "SECRETREPO", "tokens": 30},
	  {"h": "dddddddddddd", "ts": 7, "end": 8, "harness": "omp", "model": "m2", "project": "secretrepo", "cwd": "/x", "tokens": 40},
	  null, 42]`)
	orig := enc(list)
	f := NewFilter(map[string]any{"projects": []any{"SecretRepo"}})
	out := FilterSessionArchive(list, f)
	eq(t, enc(list), orig)
	eq(t, len(out), 1)
	eq(t, g(out[0], "h"), "bbbbbbbbbbbb")
	out[0].(map[string]any)["tokens"] = 999.0
	eq(t, g(list.([]any)[1], "tokens"), 20.0)
	pf := NewFilter(map[string]any{"paths": []any{"/work/me/Private"}})
	bp := FilterSessionArchive(decode(`[{"h": "aaaaaaaaaaaa", "ts": 1, "project": "Visible", "cwd": "/work/me/Private/repo"},
	  {"h": "bbbbbbbbbbbb", "ts": 2, "project": "Visible", "cwd": "/work/me/Public/repo"}]`), pf)
	eq(t, len(bp), 1)
	eq(t, g(bp[0], "h"), "bbbbbbbbbbbb")
	eq(t, FilterSessionArchive(nil, f), []any{})
	eq(t, FilterSessionArchive(map[string]any{}, f), []any{})
	_ = FilterSessionArchive(list, panicky{})
}

func TestPathBases(t *testing.T) {
	f := NewFilter(map[string]any{"paths": []any{"/work/me/Private", `C:\Work\Secret`}})
	eq(t, f.IsHiddenArchiveName("Private"), true)
	eq(t, f.IsHiddenArchiveName("Private#123456"), true)
	eq(t, f.IsHiddenArchiveName("secret#abcdef"), true)
	eq(t, f.IsHiddenArchiveName("Visible"), false)
	archive := decode(`{
	  "days": {"2026-05-10": {"claude": {"calls": 2, "tokens": 20, "roots": 2, "agents": 2,
	    "buckets": [[9, "p", "m", "Visible", 10, 0, 0, 0, 0.1, 0, 1], [10, "p", "m", "Private", 10, 0, 0, 0, 0.2, 0, 1]]}}},
	  "models": {"2026-05-10": {"claude|p|m": {"n": 2, "i": 20}}},
	  "projects": {"2026-05-10": {"claude|Private#123456|main": {"pk": "Private#123456", "nm": "Visible"}, "claude|Visible#123456|main": {"pk": "Visible#123456", "nm": "Visible"}}},
	  "records": {"longestSession": {"project": "Private", "ms": 1}, "bestCacheHit": {"project": "Visible", "rate": 0.9}}}`)
	out := FilterArchivedStats(archive, f)
	b := g(out, "days", "2026-05-10", "claude", "buckets").([]any)
	eq(t, len(b), 1)
	eq(t, b[0].([]any)[3], "Visible")
	eq(t, g(out, "models", "2026-05-10"), nil)
	eq(t, keys(g(out, "projects", "2026-05-10")), []string{"claude|Visible#123456|main"})
	eq(t, g(out, "records", "longestSession"), nil)
	eq(t, g(out, "records", "bestCacheHit", "project"), "Visible")
	s := FilterSessionArchive(decode(`[{"h": "aaaaaaaaaaaa", "ts": 1, "project": "Private", "tokens": 1},
	  {"h": "bbbbbbbbbbbb", "ts": 2, "project": "Visible", "projectKey": "Private#123456", "tokens": 2},
	  {"h": "cccccccccccc", "ts": 3, "project": "Visible", "projectKey": "Visible#123456", "tokens": 3}]`), f)
	eq(t, len(s), 1)
	eq(t, g(s[0], "h"), "cccccccccccc")
}
