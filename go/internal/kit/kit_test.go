package kit

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/harness"
	"kulis/internal/jv"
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
	if m.m.Len() != 3 || m.Get("a") != "" || m.Get("b") != "b!" || m.Get("d") != "d!" {
		t.Errorf("len=%d a=%q b=%q d=%q", m.m.Len(), m.Get("a"), m.Get("b"), m.Get("d"))
	}
}

func TestSinceAndNow(t *testing.T) {
	env := harness.Env{Now: 1e12}
	if m, n := Limits(env, adapters.DiscoverOpts{}); m != 1e12-safe.WindowMs || n != safe.MaxFiles {
		t.Errorf("default limits: %v, %d", m, n)
	}
	if m, n := Limits(env, adapters.DiscoverOpts{SinceMs: 5, MaxFiles: 7}); m != 1e12-5 || n != 7 {
		t.Errorf("limits: %v, %d", m, n)
	}
	if NowOf(harness.Env{Now: 42}) != 42 || NowOf(harness.Env{}) <= 0 {
		t.Error("NowOf")
	}
}

func TestDetectAndDiscoverRoots(t *testing.T) {
	home := t.TempDir()
	env := harness.Env{Home: home, Platform: "darwin"}
	if d := NewBase("pi", "", "").Detect(env); d.State != "absent" {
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
	if d := NewBase("pi", "", "").Detect(env); d.State != "ok" {
		t.Errorf("populated home: %+v", d)
	}
	refs := DiscoverRoots("pi", env, adapters.DiscoverOpts{SinceMs: 1e12}, func(f safe.WalkedFile) *adapters.SourceRef {
		return &adapters.SourceRef{Path: f.Path, Kind: "jsonl"}
	})
	if len(refs) != 1 || refs[0].Path != p {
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

// Expected values are what the JS uriToPath returns.
func TestURIToPathForms(t *testing.T) {
	for in, want := range map[string]string{
		"file://C:/w/x":       "C:/w/x",
		`file:///C:\w\x`:      "C:/w/x",
		`file://C:\w\x`:       "C:/w/x",
		"file:///c%3A/w/x":    "c:/w/x",
		"file:///a/../b":      "/b",
		"file:///x/%2e%2e/y/": "/y/",
		"file:///a%20b#frag":  "/a b",
		"file://localhost/x":  "/x",
		"file:///x%ff":        "",
		"file:///100%":        "",
		`C:\w`:                `C:\w`,
		"/plain/../kept":      "/plain/../kept",
		"relative":            "",
	} {
		if got, _ := URIToPath(in); got != want {
			t.Errorf("URIToPath(%q) = %q, want %q", in, got, want)
		}
	}
}

// Expected values are what the JS filesFromToolInput (path.win32) returns.
func TestWindowsToolPaths(t *testing.T) {
	for _, c := range [][3]string{
		{`\\srv\\share\\dir\f.js`, "", `\\srv\share\dir\f.js`}, // doubled separators keep the UNC root
		{`x.js`, `\\srv\\share`, `\\srv\share\x.js`},
		{`..\..\x.js`, `\\srv\share\a`, `\\srv\share\x.js`},
		{`\\?\C:\w\..\f.js`, "", `\\?\C:\f.js`},
		{`\\wsl$\Ubuntu\w\f.js`, "", `\\wsl$\Ubuntu\w\f.js`},
		{`\w\f.js`, `C:\p`, `C:\w\f.js`},
		{`c:/w/./x/../f.js`, "", `c:\w\f.js`},
	} {
		if got := absolutize(c[0], c[1]); got != c[2] {
			t.Errorf("absolutize(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}

func TestDiscoverRootsSkipsBeforeTheCap(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".codex", "sessions")
	now := time.Now()
	for i, rel := range []string{"a/b/c/d/e/f/g/keep.jsonl", "skip1.jsonl", "skip2.jsonl"} { // the skipped ones are newer
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		at := now.Add(time.Duration(i-10) * time.Minute)
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	refs := DiscoverRoots("codex", harness.Env{Home: home}, adapters.DiscoverOpts{MaxFiles: 1}, func(f safe.WalkedFile) *adapters.SourceRef {
		if strings.HasPrefix(filepath.Base(f.Path), "skip") {
			return nil
		}
		return &adapters.SourceRef{Kind: "jsonl"}
	})
	if len(refs) != 1 || filepath.Base(refs[0].Path) != "keep.jsonl" {
		t.Errorf("refs %+v", refs)
	}
}

func TestClock(t *testing.T) {
	var c Clock
	raw := func(s string) jv.Raw { return jv.Of([]byte(s)) }
	for i, x := range []struct{ got, want float64 }{
		{c.Last(5), 5},
		{c.At(5, nil, raw(`"no date"`)), 5},
		{c.At(6), 5},
		{c.At(6, nil, raw(`1768471200000`), raw(`1768471300000`)), 1768471200000},
		{c.At(6, raw(`0`)), 1768471200000},
		{c.Last(6), 1768471200000},
	} {
		if x.got != x.want {
			t.Errorf("%d: %v, want %v", i, x.got, x.want)
		}
	}
}
