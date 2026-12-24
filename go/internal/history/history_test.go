package history

import (
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRoundTripModeAndSkip(t *testing.T) {
	home := t.TempDir()
	h := New(home, func() float64 { return 1000 })
	if s := h.Load(); s.Sections["stats"] != nil || h.Status()["state"] != "ok" {
		t.Fatal("absent file should load empty and be ok")
	}
	d := []Section{{"stats", map[string]any{"days": map[string]any{"2026-01-01": map[string]any{"x": 1.0}}}}, {"limits", map[string]any{"a": 1.0}}, {"alerts", map[string]any{"k": "v"}}}
	if !h.Save(d...) {
		t.Fatal("first save")
	}
	if h.Save(d...) {
		t.Fatal("unchanged save must be skipped")
	}
	st, err := os.Stat(Path(home))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode().Perm())
	}
	b, _ := os.ReadFile(Path(home))
	if !strings.HasPrefix(string(b), `{"v":1,"savedAt":1000,"stats":`) || strings.Contains(string(b), `"net"`) {
		t.Fatalf("content: %s", b)
	}
	s := New(home, nil).Load()
	if plainObj(s.Sections["alerts"])["k"] != "v" || plainObj(s.Sections["limits"])["a"] != 1.0 {
		t.Fatalf("load: %+v", s)
	}
}

func TestUnusableFileMovedAside(t *testing.T) {
	home := t.TempDir()
	p := Path(home)
	os.MkdirAll(filepath.Dir(p), 0o700)
	os.WriteFile(p, []byte("{not json"), 0o600)
	h := New(home, func() float64 { return 5 })
	h.Load()
	if h.Status()["reason"] != "parse error" {
		t.Fatalf("status %v", h.Status())
	}
	if !h.Save(Section{"stats", map[string]any{}}, Section{"limits", nil}) {
		t.Fatal("save")
	}
	if _, err := os.Stat(p + ".bad-5"); err != nil {
		t.Fatal("bad file not kept")
	}
	if h.Status()["movedTo"] != "history.json.bad-5" {
		t.Fatalf("status %v", h.Status())
	}
}

func TestWrongVersion(t *testing.T) {
	home := t.TempDir()
	p := Path(home)
	os.MkdirAll(filepath.Dir(p), 0o700)
	os.WriteFile(p, []byte(`{"v":2}`), 0o600)
	h := New(home, nil)
	h.Load()
	if h.Status()["reason"] != "unknown version" {
		t.Fatal(h.Status())
	}
}

// One infinite number in a section must become null like in JSON.stringify, not turn the whole section into null: that
// wiped every archived day of the file.
func TestNonFiniteNumberKeepsTheSection(t *testing.T) {
	home := t.TempDir()
	h := New(home, func() float64 { return 1000 })
	h.Load()
	d := []Section{{"stats", map[string]any{"days": map[string]any{"2026-01-01": map[string]any{"x": 1.0, "bad": []any{math.Inf(1), math.NaN(), 2.0}}}}}, {"limits", map[string]any{"a": []float64{1, math.Inf(-1)}}}}
	if !h.Save(d...) {
		t.Fatal("save")
	}
	b, _ := os.ReadFile(Path(home))
	if !strings.Contains(string(b), `"stats":{"days":{"2026-01-01":{"bad":[null,null,2],"x":1}}},"limits":{"a":[1,null]}`) {
		t.Fatalf("content: %s", b)
	}
	// A value that cannot be encoded at all keeps the last file.
	if h.Save(Section{"stats", map[string]any{"c": make(chan int)}}) || h.Status()["savingFailed"] != true {
		t.Fatalf("unencodable state: %v", h.Status())
	}
	if c, _ := os.ReadFile(Path(home)); string(c) != string(b) {
		t.Fatal("the last file was replaced")
	}
}
