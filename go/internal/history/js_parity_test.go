package history

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"

	"kulis/internal/safe"
)

// Ports of the history file cases of the removed Node tests (history, history-ext, history-models).

func jhHome(t *testing.T) string {
	t.Helper()
	h, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func jhNames(t *testing.T, dir string) []string {
	t.Helper()
	es, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range es {
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out
}

func jhRaw(t *testing.T, home string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(Path(home))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestFreshHomeLoadsEveryKeyAsNil(t *testing.T) {
	s := New(jhHome(t), func() float64 { return 5 }).Load()
	if s.Sections["stats"] != nil || s.Sections["limits"] != nil || s.Sections["net"] != nil || s.Sections["alerts"] != nil || s.Sections["budget"] != nil || s.Sections["prices"] != nil ||
		s.Sections["limitSamples"] != nil || s.Sections["sessions"] != nil {
		t.Fatalf("fresh load: %+v", s)
	}
}

func TestSaveWritesV1WithNetAndAlertsAndSkipsUnchanged(t *testing.T) {
	home := jhHome(t)
	h := New(home, func() float64 { return 2000 })
	net := map[string]any{"openrouter": map[string]any{"fetchedAt": 1.0, "entries": map[string]any{"a/b": map[string]any{"in": 1.0, "out": 2.0}}}}
	alerts := map[string]any{"instances": map[string]any{"claude:five_hour:1": 85.0}}
	stats, limits := map[string]any{"days": map[string]any{}}, map[string]any{"claude": map[string]any{}}
	if !h.Save(Section{"stats", stats}, Section{"limits", limits}, Section{"net", net}, Section{"alerts", alerts}) {
		t.Fatal("first save")
	}
	raw := jhRaw(t, home)
	if raw["v"] != 1.0 || raw["savedAt"] != 2000.0 || !reflect.DeepEqual(raw["net"], net) || !reflect.DeepEqual(raw["alerts"], alerts) {
		t.Fatalf("file: %v", raw)
	}
	if got := jhNames(t, filepath.Dir(Path(home))); !reflect.DeepEqual(got, []string{"history.json"}) {
		t.Fatalf("state dir: %v (no temp file may stay behind)", got)
	}
	back := New(home, nil).Load()
	if !reflect.DeepEqual(back.Sections["stats"], stats) || !reflect.DeepEqual(back.Sections["limits"], limits) || !reflect.DeepEqual(back.Sections["net"], net) ||
		!reflect.DeepEqual(back.Sections["alerts"], alerts) || back.Sections["budget"] != nil || back.Sections["prices"] != nil || back.Sections["limitSamples"] != nil || back.Sections["sessions"] != nil {
		t.Fatalf("load: %+v", back)
	}
	if h.Save(Section{"stats", stats}, Section{"limits", limits}, Section{"net", net}, Section{"alerts", alerts}) {
		t.Fatal("unchanged content must not be rewritten")
	}
	if !h.Save(Section{"stats", stats}, Section{"limits", limits}, Section{"net", map[string]any{"x": 1.0}}, Section{"alerts", alerts}) {
		t.Fatal("a change to net only must be written")
	}
	if !h.Save(Section{"stats", stats}, Section{"limits", limits}, Section{"net", map[string]any{"x": 1.0}}, Section{"alerts", map[string]any{"y": 2.0}}) {
		t.Fatal("a change to alerts only must be written")
	}
	back = New(home, nil).Load()
	if !reflect.DeepEqual(back.Sections["net"], map[string]any{"x": 1.0}) || !reflect.DeepEqual(back.Sections["alerts"], map[string]any{"y": 2.0}) {
		t.Fatalf("after the changes: %+v", back)
	}
}

func TestFileAndDirectoryAreOwnerOnlyAndAnEasierModeIsTightened(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes")
	}
	home := jhHome(t)
	h := New(home, func() float64 { return 1 })
	if !h.Save(Section{"stats", map[string]any{"days": map[string]any{}}}, Section{"limits", map[string]any{}}) {
		t.Fatal("save")
	}
	mode := func(p string) os.FileMode {
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		return st.Mode().Perm()
	}
	if m := mode(Path(home)); m != 0o600 {
		t.Fatalf("file mode %v", m)
	}
	if m := mode(filepath.Dir(Path(home))); m != 0o700 {
		t.Fatalf("dir mode %v", m)
	}
	if err := os.Chmod(Path(home), 0o644); err != nil {
		t.Fatal(err)
	}
	if !New(home, func() float64 { return 2 }).Save(Section{"stats", map[string]any{"days": map[string]any{"x": 1.0}}}, Section{"limits", nil}) {
		t.Fatal("second save")
	}
	if m := mode(Path(home)); m != 0o600 {
		t.Fatalf("mode after a rewrite: %v", m)
	}
}

func TestOldV1FileWithoutNewKeysLoadsAndIsLeftAlone(t *testing.T) {
	home := jhHome(t)
	h := New(home, func() float64 { return 7 })
	if !h.Save(Section{"stats", map[string]any{"days": map[string]any{"d": 1.0}}}, Section{"limits", map[string]any{"claude": map[string]any{"z": 1.0}}}) {
		t.Fatal("save")
	}
	raw := jhRaw(t, home)
	delete(raw, "net")
	delete(raw, "alerts")
	b, _ := json.Marshal(raw)
	if err := os.WriteFile(Path(home), b, 0o600); err != nil {
		t.Fatal(err)
	}
	h2 := New(home, nil)
	s := h2.Load()
	if !reflect.DeepEqual(s.Sections["stats"], map[string]any{"days": map[string]any{"d": 1.0}}) || !reflect.DeepEqual(s.Sections["limits"], map[string]any{"claude": map[string]any{"z": 1.0}}) {
		t.Fatalf("load: %+v", s)
	}
	if s.Sections["net"] != nil || s.Sections["alerts"] != nil || h2.Status()["state"] != "ok" {
		t.Fatalf("new keys / status: %+v %v", s, h2.Status())
	}
	if got := jhNames(t, filepath.Dir(Path(home))); !reflect.DeepEqual(got, []string{"history.json"}) {
		t.Fatalf("a load moved or copied the file: %v", got)
	}
	if after, _ := os.ReadFile(Path(home)); string(after) != string(b) {
		t.Fatal("load rewrote the file")
	}
}

func TestOldFileWithoutModelsRoundTrips(t *testing.T) {
	home := jhHome(t)
	if err := os.MkdirAll(filepath.Dir(Path(home)), 0o700); err != nil {
		t.Fatal(err)
	}
	old := `{"v":1,"savedAt":1,"stats":{"days":{"2025-06-10":{"claude":{"calls":3,"tokens":300,"roots":1,"agents":1,"buckets":[[10,"anthropic","m","p",100,10,0,0,1,0,3]]}}},"records":{}},"limits":null}`
	if err := os.WriteFile(Path(home), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	h := New(home, func() float64 { return 5 })
	s := h.Load()
	if h.Status()["state"] != "ok" || s.Sections["stats"] == nil || plainObj(s.Sections["stats"])["models"] != nil {
		t.Fatalf("load: %+v %v", s, h.Status())
	}
	if !h.Save(Section{"stats", s.Sections["stats"]}, Section{"limits", nil}) {
		t.Fatal("save")
	}
	back := jhRaw(t, home)
	calls := back["stats"].(map[string]any)["days"].(map[string]any)["2025-06-10"].(map[string]any)["claude"].(map[string]any)["calls"]
	if back["v"] != 1.0 || calls != 3.0 {
		t.Fatalf("round trip: %v", back)
	}
}

func TestSaveWithoutOptionalKeysKeepsV1(t *testing.T) {
	home := jhHome(t)
	if !New(home, func() float64 { return 1 }).Save(Section{"stats", map[string]any{}}, Section{"limits", map[string]any{}}) {
		t.Fatal("save")
	}
	raw := jhRaw(t, home)
	if raw["v"] != 1.0 {
		t.Fatalf("v = %v", raw["v"])
	}
	for _, k := range []string{"net", "alerts", "budget", "prices", "limitSamples", "sessions"} {
		if _, has := raw[k]; has {
			t.Errorf("optional key %q written although empty", k)
		}
	}
	if s := New(home, nil).Load(); s.Sections["net"] != nil || s.Sections["alerts"] != nil {
		t.Fatalf("%+v", s)
	}
}

func TestOnlyHistoryJSONExistsUnderTheStateDirectory(t *testing.T) {
	home := jhHome(t)
	h := New(home, func() float64 { return 1 })
	h.Save(Section{"stats", map[string]any{}}, Section{"limits", map[string]any{}}, Section{"net", map[string]any{"a": 1.0}}, Section{"alerts", map[string]any{"b": 1.0}})
	if got := jhNames(t, filepath.Join(home, ".config")); !reflect.DeepEqual(got, []string{"kulis"}) {
		t.Fatalf(".config: %v", got)
	}
	if got := jhNames(t, filepath.Dir(Path(home))); !reflect.DeepEqual(got, []string{"history.json"}) {
		t.Fatalf("state dir: %v", got)
	}
	for _, e := range []string{".claude", ".omp", ".codex", ".gemini", ".vibe"} {
		if _, err := os.Stat(filepath.Join(home, e)); err == nil {
			t.Errorf("saving touched %s", e)
		}
	}
}

func TestGarbageAndUnknownVersionLoadAsEmpty(t *testing.T) {
	home := jhHome(t)
	h := New(home, func() float64 { return 1 })
	h.Save(Section{"stats", map[string]any{}}, Section{"limits", map[string]any{}}, Section{"net", map[string]any{"a": 1.0}}, Section{"alerts", map[string]any{"b": 1.0}})
	if err := os.WriteFile(Path(home), []byte(`{"v":2,"net":{"a":1}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h2 := New(home, nil)
	s := h2.Load()
	if s.Sections["stats"] != nil || s.Sections["net"] != nil || s.Sections["alerts"] != nil || h2.Status()["reason"] != "unknown version" {
		t.Fatalf("v2: %+v %v", s, h2.Status())
	}
	if err := os.WriteFile(Path(home), []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	if s := New(home, nil).Load(); s.Sections["net"] != nil || s.Sections["stats"] != nil {
		t.Fatalf("garbage: %+v", s)
	}
}

func TestUnknownVersionIsMovedAsideNotOverwritten(t *testing.T) {
	home := jhHome(t)
	if err := os.MkdirAll(filepath.Dir(Path(home)), 0o700); err != nil {
		t.Fatal(err)
	}
	future := `{"v":2,"stats":{"models":{}}}`
	if err := os.WriteFile(Path(home), []byte(future), 0o600); err != nil {
		t.Fatal(err)
	}
	h := New(home, func() float64 { return 7 })
	if s := h.Load(); s.Sections["stats"] != nil {
		t.Fatalf("a v2 file was read as v1: %+v", s)
	}
	if h.Status()["reason"] != "unknown version" {
		t.Fatalf("status: %v", h.Status())
	}
	if !h.Save(Section{"stats", map[string]any{"days": map[string]any{}, "records": map[string]any{}}}, Section{"limits", nil}) {
		t.Fatal("save")
	}
	kept, err := os.ReadFile(Path(home) + ".bad-7")
	if err != nil || string(kept) != future {
		t.Fatalf("the v2 file was not kept: %q %v", kept, err)
	}
	if jhRaw(t, home)["v"] != 1.0 {
		t.Fatal("the new file is not v1")
	}
}

func TestSymlinkedStateDirectoryOrTargetIsRefused(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks")
	}
	home := jhHome(t)
	// ~/.config/kulis -> ~/.claude: refused, and nothing is written into the agent directory.
	agent := filepath.Join(home, ".claude")
	if err := os.MkdirAll(agent, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".config"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(Path(home))
	if err := os.Symlink(agent, dir); err != nil {
		t.Skip("cannot create symlinks:", err)
	}
	if New(home, func() float64 { return 1 }).Save(Section{"stats", map[string]any{}}, Section{"limits", map[string]any{}}) {
		t.Fatal("a save through a symlinked state directory succeeded")
	}
	if got := jhNames(t, agent); len(got) != 0 {
		t.Fatalf("the agent directory received %v", got)
	}
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	// A symlinked target file is refused too, and what it points to stays as it is.
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(home, "victim.json")
	if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, Path(home)); err != nil {
		t.Fatal(err)
	}
	if New(home, func() float64 { return 1 }).Save(Section{"stats", map[string]any{}}, Section{"limits", map[string]any{}}) {
		t.Fatal("a save over a symlinked history.json succeeded")
	}
	if b, _ := os.ReadFile(victim); string(b) != "keep" {
		t.Fatalf("the link target was changed: %q", b)
	}
}

func TestWritesOutsideKulisOwnFileAreDenied(t *testing.T) {
	home := jhHome(t)
	for _, p := range []string{
		filepath.Join(home, ".claude", "x.json"),
		filepath.Join(home, ".config", "kulis", "sub", "x.json"),
		filepath.Join(home, ".config", "x.json"),
		filepath.Join(home, ".omp", "agent", "h.json"),
		"",
	} {
		if err := safe.AssertKulisWritable(p, home); !errors.Is(err, safe.ErrDenied) {
			t.Errorf("%q: %v, want a denial", p, err)
		}
	}
	if err := safe.AssertKulisWritable(Path(home), home); err != nil {
		t.Errorf("the history file itself: %v", err)
	}
	if !strings.HasSuffix(filepath.ToSlash(Path(home)), "/.config/kulis/history.json") {
		t.Errorf("history path = %s", Path(home))
	}
}
