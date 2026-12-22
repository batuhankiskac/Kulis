package ctxwin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// Port of the original JS test context plus the context windows of ../pricing/testdata/parity.json (recorded from the original JS implementation).

const bundledPath = "../../../pricing/context.json"

func write(t *testing.T, file string, list []any) {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"models": list, "entries": list})
	if err := os.WriteFile(file, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func win(v *float64) float64 {
	if v == nil {
		return -1
	}
	return *v
}

func TestAC8Bundled(t *testing.T) {
	tb := Load(bundledPath, "")
	for _, c := range []struct {
		m, p string
		w    float64
	}{
		{"claude-opus-4-6[1m]", "anthropic", 1000000}, {"claude-sonnet-4-5-1m", "anthropic", 1000000},
		{"claude-sonnet-4-5", "anthropic", 200000}, {"claude-opus-4-1", "claude", 200000}, {"claude-3-5-haiku-20241022", "anthropic", 200000},
		{"qwen4-35b-a3b", "kaggle-qwen4", 131072}, {"qwen4-35b-a3b", "colab-qwen4", 131072}, {"qwen4-35b-a3b", "nvidia-nim", 131072}, {"qwen4-35b-a3b", "whatever", 131072},
	} {
		if got := win(tb.Lookup(c.m, c.p)); got != c.w {
			t.Errorf("%s/%s = %v", c.m, c.p, got)
		}
	}
	if tb.Lookup("totally-unknown-model-zzz-9000", "mystery") != nil || tb.Lookup("", "") != nil {
		t.Fatal("unknown must be nil")
	}
	if len(tb.Entries) == 0 || len(tb.Warnings) != 0 {
		t.Fatal(tb.Warnings)
	}
	for _, e := range tb.Entries {
		if e.Match == "" || e.Window <= 0 || e.Source != "bundled" {
			t.Fatalf("%+v", e)
		}
	}
	d := tb.Describe()
	if len(d["entries"].([]any)) != len(tb.Entries) || d["warnings"] == nil {
		t.Fatal("describe")
	}
}

func TestAC8OverrideOrder(t *testing.T) {
	dir := t.TempDir()
	b, o := filepath.Join(dir, "b.json"), filepath.Join(dir, "o.json")
	write(t, b, []any{map[string]any{"match": "foo-*", "window": 1000}, map[string]any{"match": "bar", "window": 2000}})
	write(t, o, []any{map[string]any{"match": "foo-special", "window": 7777}, map[string]any{"match": "bar", "provider": "p1", "window": 3333}})
	tb := Load(b, o)
	if len(tb.Warnings) != 0 {
		t.Fatal(tb.Warnings)
	}
	var src []string
	for _, e := range tb.Entries {
		src = append(src, e.Source)
	}
	if len(src) != 4 || src[0] != "user" || src[1] != "user" || src[2] != "bundled" || tb.Entries[0].Match != "foo-special" {
		t.Fatal(src)
	}
	for _, c := range []struct {
		m, p string
		w    float64
	}{{"foo-special", "x", 7777}, {"foo-other", "x", 1000}, {"bar", "p1", 3333}, {"bar", "p2", 2000}} {
		if got := win(tb.Lookup(c.m, c.p)); got != c.w {
			t.Errorf("%s/%s = %v", c.m, c.p, got)
		}
	}
	d := tb.Describe()["entries"].([]any)
	if d[1].(map[string]any)["provider"] != "p1" {
		t.Fatalf("%v", d[1])
	}
	if _, ok := d[0].(map[string]any)["provider"]; ok {
		t.Fatal("absent provider must stay absent")
	}
}

func TestAC8BadFiles(t *testing.T) {
	dir := t.TempDir()
	if w := Load(bundledPath, filepath.Join(dir, "nope.json")).Warnings; len(w) != 0 {
		t.Fatal(w)
	}
	o := filepath.Join(dir, "o.json")
	os.WriteFile(o, []byte("{ not json !!"), 0o644)
	tb := Load(bundledPath, o)
	if len(tb.Warnings) == 0 || win(tb.Lookup("claude-opus-4-1", "anthropic")) != 200000 {
		t.Fatal("malformed override")
	}
	for _, body := range []string{"[1,2,3]", "null"} {
		os.WriteFile(o, []byte(body), 0o644)
		if w := Load(bundledPath, o).Warnings; len(w) != 1 || w[0] != "override ignored: not a JSON object" {
			t.Fatal(w)
		}
	}
	write(t, o, []any{
		map[string]any{"match": "good-model", "window": 4096}, map[string]any{"match": "no-window"},
		map[string]any{"match": "neg", "window": -5}, map[string]any{"match": "str", "window": "big"},
		map[string]any{"window": 100}, nil, "junk",
	})
	tb = Load(bundledPath, o)
	if len(tb.Warnings) != 6 || win(tb.Lookup("good-model", "x")) != 4096 || tb.Lookup("no-window", "x") != nil || tb.Lookup("neg", "x") != nil || tb.Lookup("str", "x") != nil {
		t.Fatalf("%q", tb.Warnings)
	}
	if tb.Warnings[1] != `user: models[2] skipped ("window" must be a positive number)` {
		t.Fatal(tb.Warnings[1])
	}
	tb = Load(filepath.Join(dir, "missing.json"), "")
	if len(tb.Warnings) != 1 || tb.Entries != nil && len(tb.Entries) != 0 {
		t.Fatal(tb.Warnings)
	}
}

func TestParityWithJS(t *testing.T) {
	raw, err := os.ReadFile("../pricing/testdata/parity.json")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Rows []struct {
			Model    string   `json:"model"`
			Provider string   `json:"provider"`
			Window   *float64 `json:"window"`
		} `json:"rows"`
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	tb := Load(bundledPath, "")
	for _, r := range data.Rows {
		if got := tb.Lookup(r.Model, r.Provider); win(got) != win(r.Window) {
			t.Errorf("%s/%s = %v, want %v", r.Model, r.Provider, win(got), win(r.Window))
		}
	}
}
