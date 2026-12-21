package kit

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/safe"
)

// Most kit helpers are checked value-for-value against the JS in adaptertest (golden helper calls);
// these cover the filesystem and state helpers the golden corpus skips.

func TestNameMapCap(t *testing.T) {
	m := NewNameMap(3)
	for _, k := range []string{"a", "b", "c"} {
		m.Set(k, k+"!")
	}
	m.Set("a", "A") // updating keeps the position (JS Map.set)
	m.Set("d", "d!")
	if m.Len() != 3 || m.Get("a") != "" || m.Get("b") != "b!" || m.Get("d") != "d!" {
		t.Errorf("len=%d a=%q b=%q d=%q", m.Len(), m.Get("a"), m.Get("b"), m.Get("d"))
	}
}

func TestSinceAndNow(t *testing.T) {
	if SinceOf(adapters.DiscoverOpts{}) != DefaultSinceMs || SinceOf(adapters.DiscoverOpts{SinceMs: 5}) != 5 {
		t.Error("SinceOf")
	}
	if NowOf(adapters.Env{Now: 42}) != 42 || NowOf(adapters.Env{}) <= 0 {
		t.Error("NowOf")
	}
}

func TestDetectAndDiscoverRoots(t *testing.T) {
	home := t.TempDir()
	env := adapters.Env{Home: home, Platform: "darwin"}
	if d := DetectRoots("pi", env, DetectOpts{}); d.State != "absent" {
		t.Errorf("empty home: %+v", d)
	}
	p := filepath.Join(home, ".pi", "agent", "sessions", "p", "a.jsonl")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".pi", "agent", "sessions", "p", "x.key"), []byte("k"), 0o600); err != nil {
		t.Fatal(err)
	}
	if d := DetectRoots("pi", env, DetectOpts{}); d.State != "ok" {
		t.Errorf("populated home: %+v", d)
	}
	refs := DiscoverRoots("pi", env, adapters.DiscoverOpts{SinceMs: 1e12}, func(f safe.WalkedFile, root string) *adapters.SourceRef {
		return &adapters.SourceRef{Path: f.Path, Kind: "jsonl"}
	}, 4)
	if len(refs) != 1 || refs[0].Path != p || refs[0].AdapterID != "pi" {
		t.Errorf("refs = %+v", refs)
	}
	if e := MtimeEvent("codex", "s1", 1000); e.Harness != "codex" || e.SessionID != "s1" || e.Ts != 1000 || e.Type != "session" {
		t.Errorf("MtimeEvent = %+v", e)
	}
}

func TestURIToPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("posix file URIs")
	}
	if p, ok := URIToPath("file:///home/demo/a%20b.js"); !ok || p != "/home/demo/a b.js" {
		t.Errorf("got %q %v", p, ok)
	}
	if _, ok := URIToPath("https://example.com/x"); ok {
		t.Error("http accepted")
	}
}

func TestToolSigStable(t *testing.T) {
	a := ToolSig("Edit", jv.Raw(`{"b":1,"a":"x"}`))
	b := ToolSig("Edit", jv.Raw(`{"a":"x","b":1}`))
	if a == "" || a != b {
		t.Errorf("key order changed the sig: %q %q", a, b)
	}
	if ToolSig("Edit", jv.Raw(`{"a":"y"}`)) == a {
		t.Error("different args, same sig")
	}
}
