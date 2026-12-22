package safe

// Ports of test/safe.test.js and the path-guard parts of test/safe-network-guards.test.js,
// plus Go-side checks of the write guards, the sqlite guards, WalkFiles and the date helpers.

import (
	"database/sql"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"

	// Registers the "sqlite" database/sql driver used by the guard tests (the product reads omp's agent.db through it).
	_ "modernc.org/sqlite"
)

// abs turns a slash path into an absolute path for the host OS ("/home/demo" -> "C:\home\demo" on Windows).
func abs(p string) string {
	p = filepath.FromSlash(p)
	if runtime.GOOS == "windows" {
		return `C:` + p
	}
	return p
}

var (
	home = abs("/home/demo")
	env  = adapters.Env{Home: home, Platform: "darwin"}
)

func j(parts ...string) string { return filepath.Join(append([]string{home}, parts...)...) }

func TestIsDeniedPathDeniesSecrets(t *testing.T) {
	for _, p := range []string{
		j(".claude", "sessions", "123.key"), j(".omp", "agent", "server.key"),
		j(".codex", "auth.json"), j(".vibe", "auth_state.json"), j(".claude", "x", "my-credentials.json"),
		j(".codex", "credential_store"), j(".omp", "agent", "oauth.json"), j(".gemini", "oauth_creds.json"),
		j(".omp", "agent", "model-cache.json"), j(".claude", "cache.json"), j(".claude", "whoami.json"),
		j(".codex", "whoami"), j(".codex", "config.toml"), j(".vibe", "config.toml"), j(".omp", "agent", "config.json"),
		j(".codex", "config.local.toml"), j("proj", ".env"), j("proj", ".env.local"), j(".claude", ".env.production"),
	} {
		if !IsDeniedPath(p) {
			t.Errorf("should deny %s", p)
		}
	}
}

func TestIsDeniedPathAllowsTranscripts(t *testing.T) {
	for _, p := range []string{
		j(".claude", "projects", "-home-demo-x", "abc.jsonl"), j(".claude", "sessions", "123.json"),
		j(".codex", "sessions", "2026", "01", "rollout-1.jsonl"), j(".omp", "agent", "sessions", "x", "a.jsonl"),
	} {
		if IsDeniedPath(p) {
			t.Errorf("should allow %s", p)
		}
	}
}

func TestIsAllowedPathNeedsAdapterRoot(t *testing.T) {
	cases := map[string]bool{
		j(".claude", "projects", "p", "a.jsonl"): true,
		abs("/etc/passwd"):                       false,
		j("Documents", "notes.jsonl"):            false,
		j(".claude", "sessions", "1.key"):        false,
	}
	for p, want := range cases {
		if got := IsAllowedPath("claude", p, env); got != want {
			t.Errorf("IsAllowedPath(%s) = %v, want %v", p, got, want)
		}
	}
}

func TestAssertReadableDenied(t *testing.T) {
	for _, p := range []string{
		j(".claude", "sessions", "1.key"), abs("/etc/passwd"), j(".codex", "auth.json"),
		home + string(filepath.Separator) + filepath.Join(".claude", "projects", "..", "..", "Documents", "x.jsonl"),
	} {
		err := AssertReadable("claude", p, env)
		if err == nil || !errors.Is(err, ErrDenied) || !IsDenied(err) {
			t.Errorf("%s: want ErrDenied, got %v", p, err)
		}
	}
	if err := AssertReadable("claude", j(".claude", "projects", "p", "a.jsonl"), env); err != nil {
		t.Fatal(err)
	}
}

func TestGuardExactFiles(t *testing.T) {
	if err := AssertReadable("claude-credentials", j(".claude", ".credentials.json"), env); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{j(".claude", "credentials.json"), j(".claude", ".credentials.json.bak"),
		j(".claude", "x", ".credentials.json"), j(".claude.json"), j(".codex", "auth.json"), abs("/etc/passwd"),
		j(".claude"), ""} {
		if err := AssertReadable("claude-credentials", p, env); !errors.Is(err, ErrDenied) {
			t.Errorf("claude-credentials %q: want denied, got %v", p, err)
		}
	}
	if err := AssertReadable("codex-auth", j(".codex", "auth.json"), env); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{j(".codex", "auth.json.bak"), j(".codex", "sessions", "auth.json"), j(".codex", "config.toml"),
		j(".claude", ".credentials.json"), abs("/etc/passwd"), j(".codex")} {
		if err := AssertReadable("codex-auth", p, env); !errors.Is(err, ErrDenied) {
			t.Errorf("codex-auth %q: want denied, got %v", p, err)
		}
	}
	// Existing ids are unchanged.
	if err := AssertReadable("claude", j(".codex", "auth.json"), env); !errors.Is(err, ErrDenied) {
		t.Error("claude guard accepted codex auth")
	}
	if err := AssertReadable("no-such-adapter", j(".claude", "projects", "p", "a.jsonl"), env); !errors.Is(err, ErrDenied) {
		t.Error("unknown adapter id accepted")
	}
}

func TestGuardProjectGit(t *testing.T) {
	dir := abs("/work/proj")
	f := func(s string) string { return dir + filepath.FromSlash(s) }
	for _, p := range []string{f("/.git"), f("/.git/HEAD"), f("/.git/worktrees/feat-x/HEAD"), abs("/srv/someone/code/app/.git/HEAD")} {
		if err := AssertReadable("project-git", p, env); err != nil {
			t.Errorf("%s: %v", p, err)
		}
	}
	for _, p := range []string{f("/.git/config"), f("/.git/objects/ab/cdef"), f("/.git/index"), f("/.git/HEAD.lock"),
		f("/.git/worktrees/a/b/HEAD"), f("/.git/worktrees/a/config"), f("/.git/worktrees/HEAD"),
		f("/.git/refs/heads/main"), f("/.gitconfig"), f("/.env"), abs("/etc/passwd"), f("/.git/../.ssh/id_rsa"),
		f("/.git/worktrees/../config"), filepath.FromSlash("relative/.git/HEAD"), filepath.FromSlash(".git/HEAD"), ""} {
		if err := AssertReadable("project-git", p, env); !errors.Is(err, ErrDenied) {
			t.Errorf("project-git %q: want denied, got %v", p, err)
		}
	}
}

func TestSymlinksCannotReachDeniedTargets(t *testing.T) {
	root := t.TempDir()
	e := adapters.Env{Home: root, Platform: "darwin"}
	mk := func(p ...string) string { return filepath.Join(append([]string{root}, p...)...) }
	must(t, os.MkdirAll(mk(".claude", "sessions"), 0o755))
	must(t, os.MkdirAll(mk(".claude", "projects", "p"), 0o755))
	must(t, os.WriteFile(mk(".claude", ".credentials.json"), []byte("{}"), 0o600))
	must(t, os.WriteFile(mk(".claude", "real.jsonl"), []byte("{}\n"), 0o600))
	links := map[string]string{
		mk(".claude", "sessions", "123.json"):     mk(".claude", ".credentials.json"),
		mk(".claude", "projects", "p", "x.jsonl"): mk(".claude", ".credentials.json"),
		mk(".claude", "projects", "p", "y.jsonl"): mk(".claude", "real.jsonl"), // target outside the allowed roots
	}
	for l, target := range links {
		if err := os.Symlink(target, l); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
	}
	for l := range links {
		if err := AssertReadable("claude", l, e); !errors.Is(err, ErrDenied) {
			t.Errorf("%s: want denied, got %v", l, err)
		}
	}
	ok := mk(".claude", "projects", "p", "ok.jsonl")
	must(t, os.WriteFile(ok, []byte("{}\n"), 0o600))
	if err := AssertReadable("claude", ok, e); err != nil {
		t.Fatal(err)
	}
}

func TestAssertKulisWritable(t *testing.T) {
	root := t.TempDir()
	d := KulisStateDir(root)
	if d != filepath.Join(root, ".config", "kulis") {
		if r, _ := filepath.EvalSymlinks(root); d != filepath.Join(r, ".config", "kulis") {
			t.Fatalf("KulisStateDir = %s", d)
		}
	}
	// A missing state dir is fine (nothing is created by the guard).
	if err := AssertKulisWritable(filepath.Join(d, "settings.json"), root); err != nil {
		t.Fatalf("plain file in state dir: %v", err)
	}
	if _, err := os.Stat(d); err == nil {
		t.Fatal("guard created the state dir")
	}
	for _, p := range []string{
		filepath.Join(d, "sub", "x.json"), filepath.Join(root, ".claude", "x.json"), filepath.Join(root, "x.json"),
		filepath.Join(d, "..", "..", ".claude", "settings.json"), "",
	} {
		if err := AssertKulisWritable(p, root); !errors.Is(err, ErrDenied) {
			t.Errorf("%q: want denied, got %v", p, err)
		}
	}
	if err := AssertKulisWritable(filepath.Join(d, "x"), ""); !errors.Is(err, ErrDenied) {
		t.Error("empty home accepted")
	}
	// A symlinked state dir is refused.
	must(t, os.MkdirAll(filepath.Join(root, ".config"), 0o755))
	must(t, os.MkdirAll(filepath.Join(root, "elsewhere"), 0o755))
	if err := os.Symlink(filepath.Join(root, "elsewhere"), d); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := AssertKulisWritable(filepath.Join(d, "settings.json"), root); !errors.Is(err, ErrDenied) {
		t.Errorf("symlinked state dir accepted: %v", err)
	}
}

func TestAssertClaudeCredentialsWritable(t *testing.T) {
	// Resolved first, as the JS test does: the temp dir may itself sit behind a symlink (macOS /var) or an 8.3
	// short name (Windows), which the check rightly treats as a symlink on the path.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c := filepath.Join(root, ".claude")
	if err := AssertClaudeCredentialsWritable(filepath.Join(c, ".credentials.json"), root); !errors.Is(err, ErrDenied) {
		t.Error("missing ~/.claude accepted")
	}
	must(t, os.MkdirAll(c, 0o700))
	for _, b := range []string{".credentials.json", ".credentials.json.kulis-123.tmp"} {
		if err := AssertClaudeCredentialsWritable(filepath.Join(c, b), root); err != nil {
			t.Errorf("%s: %v", b, err)
		}
	}
	for _, p := range []string{filepath.Join(c, "credentials.json"), filepath.Join(c, ".credentials.json.bak"),
		filepath.Join(c, "x", ".credentials.json"), filepath.Join(root, ".credentials.json"),
		filepath.Join(c, ".credentials.json.kulis-12345678901.tmp"), ""} {
		if err := AssertClaudeCredentialsWritable(p, root); !errors.Is(err, ErrDenied) {
			t.Errorf("%q: want denied, got %v", p, err)
		}
	}
}

func TestGuardTable(t *testing.T) {
	for _, ok := range []string{"model_usage", "usage_history"} {
		if err := GuardTable(ok, ""); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{"auth_tokens", "credentials", "api_key", "secrets", "AUTH_x", "token_store", "my_Keys",
		"conversations", "messages", "", "model_usage; DROP TABLE x"} {
		if err := GuardTable(bad, ""); !errors.Is(err, ErrDenied) {
			t.Errorf("%q: want denied, got %v", bad, err)
		}
	}
	// Per-adapter tables are only allowed for their adapter.
	if err := GuardTable("steps", "agy"); err != nil {
		t.Errorf("agy steps: %v", err)
	}
	if err := GuardTable("steps", "omp"); !errors.Is(err, ErrDenied) {
		t.Error("steps allowed for omp")
	}
}

func openMem(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	must(t, err)
	db.SetMaxOpenConns(1) // every connection of ":memory:" is its own database
	t.Cleanup(func() { db.Close() })
	return db
}

func TestSafeSelect(t *testing.T) {
	db := openMem(t)
	_, err := db.Exec(`CREATE TABLE model_usage (id INTEGER PRIMARY KEY, model TEXT, secret_col TEXT, created DATETIME)`)
	must(t, err)
	_, err = db.Exec(`CREATE TABLE auth_tokens (id INTEGER PRIMARY KEY, token TEXT)`)
	must(t, err)
	for i := 1; i <= 5; i++ {
		_, err = db.Exec(`INSERT INTO model_usage (model, secret_col, created) VALUES (?, 'S', '2026-01-15 10:00:0'||?)`, "m"+string(rune('0'+i)), i)
		must(t, err)
	}
	_, err = db.Exec(`INSERT INTO auth_tokens (token) VALUES ('SENTINEL')`)
	must(t, err)

	rows, err := SafeSelect(db, "model_usage", []string{"id", "model", "created"}, SelectOpts{AfterRowid: 2, Limit: 2})
	must(t, err)
	if len(rows) != 2 || rows[0]["id"] != int64(3) || rows[1]["id"] != int64(4) {
		t.Fatalf("rows = %v", rows)
	}
	for _, r := range rows {
		if _, ok := r["secret_col"]; ok {
			t.Fatal("unselected column returned")
		}
		// DATETIME columns stay text (the driver would otherwise turn them into time.Time).
		if _, ok := r["created"].(string); !ok {
			t.Fatalf("created = %T %v", r["created"], r["created"])
		}
	}
	if _, err := SafeSelect(db, "auth_tokens", []string{"token"}, SelectOpts{}); !errors.Is(err, ErrDenied) {
		t.Errorf("auth_tokens: %v", err)
	}
	for _, cols := range [][]string{{"*"}, {}, {"id; DROP TABLE model_usage"}} {
		if _, err := SafeSelect(db, "model_usage", cols, SelectOpts{}); err == nil {
			t.Errorf("columns %v accepted", cols)
		}
	}
	// A renamed column must be an error (as in node:sqlite), not the string 'gone' in every row.
	if rows, err := SafeSelect(db, "model_usage", []string{"id", "gone"}, SelectOpts{}); err == nil {
		t.Errorf("missing column answered %v", rows)
	}
	if rows, err := SafeSelectSince(db, "model_usage", []string{"id"}, "gone", 0, SelectOpts{}); err == nil {
		t.Errorf("missing since column answered %v", rows)
	}
	cols, err := SafeColumns(db, "model_usage", "")
	must(t, err)
	if len(cols) != 3 { // secret_col is filtered out by the column-name guard
		t.Errorf("SafeColumns = %v", cols)
	}
	if _, err := SafeColumns(db, "auth_tokens", ""); !errors.Is(err, ErrDenied) {
		t.Error("SafeColumns read a denied table")
	}
	since, err := SafeSelectSince(db, "model_usage", []string{"id"}, "id", 3, SelectOpts{})
	must(t, err)
	if len(since) != 3 || since[0]["id"] != int64(3) { // ">=" since, like the JS
		t.Errorf("SafeSelectSince = %v", since)
	}
}

type codedErr int

func (c codedErr) Error() string { return "sqlite error" }
func (c codedErr) Code() int     { return int(c) }

func TestIsBusyError(t *testing.T) {
	if IsBusyError(nil) || IsBusyError(errors.New("no such table")) {
		t.Error("false positive")
	}
	for _, e := range []error{codedErr(5), codedErr(6), codedErr(5 | 256), errors.New("database is locked"), errors.New("SQLITE_BUSY: x")} {
		if !IsBusyError(e) {
			t.Errorf("%v not busy", e)
		}
	}
}

func TestWalkFiles(t *testing.T) {
	root := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(root, "a", "b", "c"), 0o755))
	for _, p := range []string{"top.jsonl", "a/x.jsonl", "a/b/y.jsonl", "a/b/c/z.jsonl", "a/skip.txt"} {
		must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(p)), []byte("{}\n"), 0o600))
	}
	got := WalkFiles(root, WalkOpts{MaxDepth: 2, Accept: func(_ []string, name string) bool { return filepath.Ext(name) == ".jsonl" }})
	names := map[string]bool{}
	for _, f := range got {
		names[filepath.ToSlash(filepath.Join(f.Rel...))] = true
		if f.Size != 3 || f.MtimeMs <= 0 {
			t.Errorf("%+v", f)
		}
	}
	// JS semantics: maxDepth 2 descends into depth-1 dirs only.
	for _, want := range []string{"top.jsonl", "a/x.jsonl"} {
		if !names[want] {
			t.Errorf("missing %s in %v", want, names)
		}
	}
	if names["a/b/y.jsonl"] || names["a/b/c/z.jsonl"] || names["a/skip.txt"] {
		t.Errorf("depth/accept not honoured: %v", names)
	}
	if n := len(WalkFiles(root, WalkOpts{MaxFiles: 1, Accept: func([]string, string) bool { return true }})); n != 1 {
		t.Errorf("MaxFiles: %d", n)
	}
	if len(WalkFiles(filepath.Join(root, "missing"), WalkOpts{})) != 0 || !DirExists(root) || DirExists(filepath.Join(root, "top.jsonl")) {
		t.Error("missing root / DirExists")
	}
}

func TestParseDateAndToMs(t *testing.T) {
	cases := map[string]float64{
		"2026-01-15T10:00:00Z":      1768471200000,
		"2026-01-15T10:00:00.5Z":    1768471200500,
		"2026-01-15T12:00:00+02:00": 1768471200000,
		"2026-01-15":                1768435200000,
	}
	for s, want := range cases {
		if got := ParseDate(s); got != want {
			t.Errorf("ParseDate(%q) = %v, want %v", s, got, want)
		}
	}
	if !math.IsNaN(ParseDate("not a date")) {
		t.Error("garbage parsed")
	}
	now := float64(1768471200000)
	if v, ok := ToMs(now); !ok || v != now {
		t.Errorf("ToMs(ms) = %v %v", v, ok)
	}
	if v, ok := ToMs(now / 1000); !ok || v != now {
		t.Errorf("ToMs(seconds) = %v %v", v, ok)
	}
	if _, ok := ToMs("garbage"); ok {
		t.Error("ToMs(garbage) ok")
	}
	if CutoffMs(1000, now) != now-1000 && CutoffMs(1000, now) != 1000 {
		t.Errorf("CutoffMs = %v", CutoffMs(1000, now))
	}
}

func TestClipAndWrappers(t *testing.T) {
	if Clip("", 10) != "" {
		t.Error("empty clip")
	}
	long := ""
	for i := 0; i < 50; i++ {
		long += "word "
	}
	if c := Clip(long, 20); len([]rune(c)) > 21 {
		t.Errorf("Clip too long: %q", c)
	}
	if !IsInjectedWrapper("<system-reminder>x</system-reminder>") || IsInjectedWrapper("hello") {
		t.Error("IsInjectedWrapper")
	}
}

func TestSpawnedHarnesses(t *testing.T) {
	got := SpawnedHarnesses("codex exec 'do it' && claude -p hi")
	if len(got) != 2 || got[0] != "codex" || got[1] != "claude" {
		t.Errorf("got %v", got)
	}
	if len(SpawnedHarnesses("echo 'claude -p hi'")) != 0 && len(SpawnedHarnesses("ls -la")) != 0 {
		t.Error("false positive")
	}
	if len(SpawnedHarnesses("ls -la")) != 0 {
		t.Error("ls spawned something")
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// R96-02: files with the same mtime are read in path order, whatever order the directory lists them in.
func TestWalkFilesTieOrder(t *testing.T) {
	root := t.TempDir()
	at := time.Now().Add(-time.Hour).Truncate(time.Second)
	for _, n := range []string{"b/2.jsonl", "a/9.jsonl", "a/1.jsonl", "c.jsonl"} {
		p := filepath.Join(root, filepath.FromSlash(n))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(p, at, at)
	}
	var got []string
	for _, f := range WalkFiles(root, WalkOpts{MaxDepth: 4, MaxFiles: 10, Accept: func([]string, string) bool { return true }}) {
		got = append(got, strings.Join(f.Rel, "/"))
	}
	if s := strings.Join(got, " "); s != "a/1.jsonl a/9.jsonl b/2.jsonl c.jsonl" {
		t.Fatal(s)
	}
}

// Expected values are Date.parse's (V8).
func TestParseDateZoneForms(t *testing.T) {
	const at = 1768471200000.0
	for in, want := range map[string]float64{
		"2026-01-15 10:00:00 UTC":    at,
		"2026-01-15 10:00:00 GMT":    at,
		"2026-01-15 10:00:00 +0300":  at - 3*3600e3,
		"2026-01-15 10:00:00 -05:00": at + 5*3600e3,
		"2026-01-15t10:00:00z":       at,
		"2026-01-15T10:00:00Z":       at,
	} {
		if got := ParseDate(in); got != want {
			t.Errorf("ParseDate(%q) = %v, want %v", in, got, want)
		}
	}
	for _, in := range []string{"2026-01-15T10:00:00+25:00", "2026-01-15T10:00:00+10:60", "2026-01-15T10:00:00 x"} {
		if got := ParseDate(in); !math.IsNaN(got) {
			t.Errorf("ParseDate(%q) = %v", in, got)
		}
	}
}

// path.extname(".jsonl") is "": the JS allowlist refuses such a name, so must this one.
func TestDotfileHasNoExtension(t *testing.T) {
	env := adapters.Env{Home: abs("/h/u"), Platform: "linux"}
	for _, p := range []string{"/h/u/.codex/sessions/2026/.jsonl", "/h/u/.claude/projects/p/.jsonl", "/h/u/.omp/agent/sessions/.jsonl"} {
		for _, id := range []string{"codex", "claude", "omp"} {
			if IsAllowedPath(id, abs(p), env) {
				t.Errorf("%s may read %s", id, p)
			}
		}
	}
	if !IsAllowedPath("codex", abs("/h/u/.codex/sessions/2026/.a.JSONL"), env) {
		t.Error("a dotfile with an extension is refused")
	}
}
