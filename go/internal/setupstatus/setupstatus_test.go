package setupstatus

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"
)

const home = "/home/demo"
const secretPath = "/opt/fixture-plugin-cache/skills/9.9.9"

var states = map[string]bool{"ok": true, "missing": true, "optional-missing": true}
var ids = []string{"skills", "team", "agy", "omp", "ffmpeg", "node", "vault"}

type fakeInfo struct {
	mode fs.FileMode
}

func (f fakeInfo) Name() string       { return "x" }
func (f fakeInfo) Size() int64        { return 10 }
func (f fakeInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeInfo) ModTime() time.Time { return time.Time{} }
func (f fakeInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeInfo) Sys() any           { return nil }

var fileInfo = fakeInfo{mode: 0o755}
var linkInfo = fakeInfo{mode: fs.ModeSymlink | 0o755}

func enoent(p string) error { return &fs.PathError{Op: "stat", Path: p, Err: fs.ErrNotExist} }

type fakeFS struct {
	plugins *string
	team    string // ok | missing | broken
	exec    map[string]bool
	plain   map[string]bool
	reads   []string
	access  []string
}

var teamRe = regexp.MustCompile(`team\.js$`)

func (f *fakeFS) ReadFile(p string) ([]byte, error) {
	f.reads = append(f.reads, p)
	if strings.HasSuffix(p, "installed_plugins.json") && f.plugins != nil {
		return []byte(*f.plugins), nil
	}
	return nil, enoent(p)
}
func (f *fakeFS) Lstat(p string) (fs.FileInfo, error) {
	if teamRe.MatchString(p) && f.team != "missing" {
		return linkInfo, nil
	}
	if f.exec[p] || f.plain[p] {
		return fileInfo, nil
	}
	return nil, enoent(p)
}
func (f *fakeFS) Stat(p string) (fs.FileInfo, error) {
	if teamRe.MatchString(p) && f.team == "ok" {
		return fileInfo, nil
	}
	if f.exec[p] || f.plain[p] {
		return fileInfo, nil
	}
	return nil, enoent(p)
}
func (f *fakeFS) Realpath(p string) (string, error) {
	if teamRe.MatchString(p) && f.team == "ok" {
		return p + ".real", nil
	}
	if f.exec[p] || f.plain[p] {
		return p, nil
	}
	return "", enoent(p)
}
func (f *fakeFS) Executable(p string) error {
	f.access = append(f.access, p)
	if f.exec[p] {
		return nil
	}
	return errors.New("EACCES")
}

func set(xs ...string) map[string]bool {
	m := map[string]bool{}
	for _, x := range xs {
		m[x] = true
	}
	return m
}

func sp(s string) *string { return &s }

var v2 = `{"version":2,"plugins":{
 "my-skills@fixture-market":[{"scope":"user","installPath":"` + secretPath + `","version":"1.2.0"},{"scope":"project","installPath":"` + secretPath + `-b","version":"1.10.0"}],
 "unrelated-plugin@fixture-market":[{"scope":"user","installPath":"/opt/other","version":"99.0.0"}]}}`
var v1 = `{"version":1,"plugins":{
 "my-skills@fixture-market":{"version":"2.0.1","installPath":"` + secretPath + `"},
 "unrelated-plugin@fixture-market":{"version":"99.0.0","installPath":"/opt/other"}}}`

func run(fsys *fakeFS, mod func(*Options)) map[string]map[string]any {
	if fsys.team == "" {
		fsys.team = "missing"
	}
	o := Options{Home: home, PathEnv: "/fx/bin:/fx/local/bin", Platform: "linux", NodeVersion: "v24.1.0", FS: fsys}
	if mod != nil {
		mod(&o)
	}
	return byID(ReadSetup(o))
}

func byID(res map[string]any) map[string]map[string]any {
	out := map[string]map[string]any{}
	for _, r := range res["rows"].([]any) {
		m := r.(map[string]any)
		out[m["id"].(string)] = m
	}
	return out
}

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func TestShape(t *testing.T) {
	res := ReadSetup(Options{Home: home, Platform: "linux", NodeVersion: "v24.1.0", FS: &fakeFS{team: "missing"}})
	var got []string
	for _, r := range res["rows"].([]any) {
		m := r.(map[string]any)
		got = append(got, m["id"].(string))
		if l, _ := m["label"].(string); l == "" {
			t.Fatal(m)
		}
		if !states[m["state"].(string)] {
			t.Fatal(m)
		}
		_ = m["detail"].(string)
		_ = m["hint"].(string)
	}
	sort.Strings(got)
	want := append([]string(nil), ids...)
	sort.Strings(want)
	eq(t, got, want)
}

func TestSkills(t *testing.T) {
	r := run(&fakeFS{plugins: sp(v2)}, nil)
	eq(t, r["skills"]["state"], "ok")
	eq(t, r["skills"]["detail"], "installed, version 1.10.0")
	b, _ := json.Marshal(r)
	if strings.Contains(string(b), "fixture-plugin-cache") {
		t.Fatal("installPath echoed")
	}
	r1 := run(&fakeFS{plugins: sp(v1)}, nil)
	eq(t, r1["skills"]["state"], "ok")
	eq(t, r1["skills"]["detail"], "installed, version 2.0.1")
	for _, p := range []*string{nil, sp("{not json"), sp("[]"), sp("{}"), sp(`{"version":2,"plugins":{"unrelated-plugin@x":[{"version":"1.0.0","installPath":"/o"}]}}`)} {
		eq(t, run(&fakeFS{plugins: p}, nil)["skills"]["state"], "missing", p)
	}
	eq(t, run(&fakeFS{plugins: sp(`{"plugins":{"my-skills@m":[{"scope":"user"}]}}`)}, nil)["skills"]["detail"], "installed")
	eq(t, run(&fakeFS{plugins: nil}, nil)["skills"]["detail"], "not installed")
	eq(t, run(&fakeFS{plugins: sp(`{"plugins":{"my-skills@m":[{"vers`)}, nil)["skills"]["detail"], "plugin list unreadable")
}

func TestTeam(t *testing.T) {
	eq(t, run(&fakeFS{team: "ok"}, nil)["team"]["state"], "ok")
	eq(t, run(&fakeFS{team: "ok"}, nil)["team"]["detail"], "linked")
	m := run(&fakeFS{team: "missing"}, nil)["team"]
	eq(t, m["state"], "missing")
	eq(t, m["detail"], "not linked")
	b := run(&fakeFS{team: "broken"}, nil)["team"]
	eq(t, b["state"], "missing")
	eq(t, b["detail"], "broken link")
}

func TestHelpersOnPath(t *testing.T) {
	f := &fakeFS{exec: set("/fx/bin/agy", "/fx/local/bin/ffmpeg"), plain: set("/fx/bin/omp")}
	r := run(f, nil)
	eq(t, r["agy"]["state"], "ok")
	eq(t, r["ffmpeg"]["state"], "ok")
	eq(t, r["omp"]["state"], "optional-missing")
	if len(f.access) == 0 {
		t.Fatal("executable check not used")
	}
	none := run(&fakeFS{}, nil)
	for _, id := range []string{"agy", "omp", "ffmpeg"} {
		eq(t, none[id]["state"], "optional-missing", id)
	}
	for _, pe := range []string{"", ":::", "/nonexistent", "relative/bin"} {
		r := run(&fakeFS{exec: set("relative/bin/agy")}, func(o *Options) { o.PathEnv = pe })
		for _, id := range []string{"agy", "omp", "ffmpeg"} {
			eq(t, r[id]["state"], "optional-missing", pe, id)
		}
	}
}

func TestNodeAndVault(t *testing.T) {
	for v, want := range map[string]string{"v24.0.0": "ok", "v25.3.1": "ok", "v22.12.0": "missing", "v9.9.9": "missing", "": "missing"} {
		eq(t, run(&fakeFS{}, func(o *Options) { o.NodeVersion = v })["node"]["state"], want, v)
	}
	eq(t, run(&fakeFS{}, func(o *Options) { o.NodeVersion = "v24.1.0" })["node"]["detail"], "24.1.0 (needs >= 24)")
	eq(t, run(&fakeFS{}, func(o *Options) { o.NodeVersion = "" })["node"]["detail"], "unknown, needs >= 24")
	eq(t, run(&fakeFS{}, func(o *Options) { o.VaultConnected = true })["vault"]["state"], "ok")
	if s := run(&fakeFS{}, nil)["vault"]["state"]; s == "ok" || !states[s.(string)] {
		t.Fatal(s)
	}
}

func TestHints(t *testing.T) {
	r := run(&fakeFS{}, nil)
	notOk := 0
	for id, row := range r {
		text := row["hint"].(string) + row["detail"].(string)
		if strings.Contains(text, "setup/") {
			t.Fatal(id)
		}
		if row["state"] == "ok" {
			continue
		}
		notOk++
		h := row["hint"].(string)
		if (id == "skills" || id == "team") && (!regexp.MustCompile(`install\.sh|doctor\.sh`).MatchString(h) || !strings.Contains(strings.ToLower(h), "terminal")) {
			t.Fatal(id, h)
		}
		if h != "" && !regexp.MustCompile(`(?i)install\.sh|doctor\.sh|terminal|install`).MatchString(h) {
			t.Fatal(id, h)
		}
	}
	if notOk < 3 {
		t.Fatal(notOk)
	}
}

func TestReadsOnlyUnderHome(t *testing.T) {
	f := &fakeFS{plugins: sp(v2), team: "ok"}
	run(f, nil)
	for _, p := range f.reads {
		if !strings.HasPrefix(p, filepath.Join(home)) {
			t.Fatal(p)
		}
	}
}

func TestNoExecInSource(t *testing.T) {
	for _, name := range []string{"setupstatus.go", "exec_unix.go", "exec_windows.go"} {
		b, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		src := string(b)
		if regexp.MustCompile(`os/exec|exec\.Command|StartProcess|ForkExec`).MatchString(src) {
			t.Fatal(name, "starts processes")
		}
		if regexp.MustCompile(`WriteFile|os\.Create|os\.Remove|os\.Mkdir|os\.Rename|os\.Symlink|os\.Chmod|net/http`).MatchString(src) {
			t.Fatal(name, "writes or networks")
		}
	}
}

func TestDemoSetup(t *testing.T) {
	a, b := DemoSetup(), DemoSetup()
	eq(t, a, b)
	r := byID(a)
	eq(t, len(r), 7)
	st := map[string]bool{}
	for _, row := range r {
		st[row["state"].(string)] = true
	}
	if !st["ok"] || len(st) < 2 {
		t.Fatal(st)
	}
	j, _ := json.Marshal(a)
	if regexp.MustCompile("/Us" + "ers/|/ho" + "me/|setup/").Match(j) {
		t.Fatal(string(j))
	}
}

type winFS struct{ have map[string]bool }

func (w winFS) Stat(p string) (fs.FileInfo, error) {
	if w.have[p] {
		return fileInfo, nil
	}
	return nil, enoent(p)
}
func (winFS) Lstat(p string) (fs.FileInfo, error) { return nil, enoent(p) }
func (winFS) Realpath(p string) (string, error)   { return "", enoent(p) }
func (winFS) ReadFile(p string) ([]byte, error)   { return nil, enoent(p) }
func (winFS) Executable(string) error             { return errors.New("X_OK is meaningless on Windows") }

func TestWindowsPathExt(t *testing.T) {
	f := winFS{have: set(`C:\tools\ffmpeg.EXE`, `C:\npm\omp.CMD`)}
	r := byID(ReadSetup(Options{Home: `C:\Demo\u`, PathEnv: `C:\tools;C:\npm`, Platform: "win32", PathExt: ".COM;.EXE;.BAT;.CMD", FS: f}))
	eq(t, r["ffmpeg"]["state"], "ok")
	eq(t, r["omp"]["state"], "ok")
	eq(t, r["agy"]["state"], "optional-missing")
	q := winFS{have: set(`C:\Tools\ffmpeg.EXE`)}
	st := func(pe string) any {
		return byID(ReadSetup(Options{Home: "/nonexistent-r80", PathEnv: pe, PathExt: ".EXE", Platform: "win32", FS: q}))["ffmpeg"]["state"]
	}
	eq(t, st(`C:\Tools`), "ok")
	eq(t, st(`"C:\Tools"`), "ok")
	eq(t, st(`"relative"`), "optional-missing")
}

func TestRealFS(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("exercises POSIX execute bits on the real file system")
	}
	h := t.TempDir()
	r := byID(ReadSetup(Options{Home: h, Platform: "linux"}))
	eq(t, r["skills"]["detail"], "not installed")
	_ = os.MkdirAll(filepath.Join(h, ".claude", "plugins"), 0o700)
	_ = os.WriteFile(filepath.Join(h, ".claude", "plugins", "installed_plugins.json"), []byte(`{"plugins":{"my-skills@m":[{"vers`), 0o600)
	eq(t, byID(ReadSetup(Options{Home: h, Platform: "linux"}))["skills"]["detail"], "plugin list unreadable")
	bin := filepath.Join(h, "bin")
	_ = os.Mkdir(bin, 0o700)
	_ = os.WriteFile(filepath.Join(bin, "agy"), []byte("x"), 0o700)
	_ = os.WriteFile(filepath.Join(bin, "omp"), []byte("x"), 0o600)
	r = byID(ReadSetup(Options{Home: h, PathEnv: bin, Platform: "linux"}))
	eq(t, r["agy"]["state"], "ok")
	if os.Geteuid() != 0 {
		eq(t, r["omp"]["state"], "optional-missing")
	}
}
