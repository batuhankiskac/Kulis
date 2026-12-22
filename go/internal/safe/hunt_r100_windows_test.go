package safe

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"unsafe"

	"kulis/internal/adapters"
)

func junction(t *testing.T, target, link string) {
	t.Helper()
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Skipf("no junctions here: %v %s", err, out)
	}
}

func shortName(t *testing.T, p string) string {
	t.Helper()
	in, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]uint16, 1024)
	n, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetShortPathNameW").Call(uintptr(unsafe.Pointer(in)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 || int(n) >= len(buf) {
		t.Skip("no short names here")
	}
	return syscall.UTF16ToString(buf[:n])
}

func tree(t *testing.T, files ...string) string {
	t.Helper()
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		p := filepath.Join(w, filepath.FromSlash(f))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return w
}

// R100-D1, Windows: filepath.EvalSymlinks fails below a junction, which read as "no such file": the check of the real
// target was skipped, and folders that had to be resolved counted as missing.
func TestJunctions(t *testing.T) {
	w := tree(t, "home/.claude/projects/p/a.jsonl", "other/b.jsonl", "home/repo/.git/HEAD")
	home := filepath.Join(w, "home")
	env := adapters.Env{Home: home, Platform: "win32"}
	junction(t, filepath.Join(w, "other"), filepath.Join(home, ".claude", "projects", "out"))
	junction(t, filepath.Join(home, ".claude", "projects", "p"), filepath.Join(home, ".claude", "projects", "in"))
	junction(t, home, filepath.Join(w, "moved"))
	if !IsAllowedPath("claude", filepath.Join(home, ".claude", "projects", "p", "a.jsonl"), env) {
		t.Error("a plain transcript is refused")
	}
	if !IsAllowedPath("claude", filepath.Join(home, ".claude", "projects", "in", "a.jsonl"), env) {
		t.Error("a junction inside the folder is refused")
	}
	if IsAllowedPath("claude", filepath.Join(home, ".claude", "projects", "out", "b.jsonl"), env) {
		t.Error("a file outside the agent's folder is allowed")
	}
	moved := filepath.Join(w, "moved")
	if !IsAllowedPath("claude", filepath.Join(moved, ".claude", "projects", "p", "a.jsonl"), adapters.Env{Home: moved, Platform: "win32"}) {
		t.Error("a home below a junction is refused")
	}
	if !IsAllowedPath("project-git", filepath.Join(moved, "repo", ".git", "HEAD"), env) {
		t.Error("a repository below a junction is refused")
	}
	for _, p := range []string{filepath.Join(moved, "repo"), filepath.Join(home, "repo")} {
		if got, err := CanonicalPath(p); err != nil || got != filepath.Join(home, "repo") {
			t.Errorf("CanonicalPath(%s) = %s, %v", p, got, err)
		}
	}
	st, err := os.Lstat(moved)
	if err != nil || !IsLink(st) || IsRegular(st) {
		t.Errorf("a junction is not taken for a link: %v %v", st, err)
	}
	for _, f := range WalkFiles(filepath.Join(home, ".claude", "projects"), WalkOpts{Accept: func([]string, string) bool { return true }}) {
		if len(f.Rel) == 0 || f.Rel[0] != "p" {
			t.Errorf("the walk went through a junction: %v", f.Rel)
		}
	}
}

// R100-D1, Windows: a home folder in another case or as a short name is still the home folder: the login can be read and
// written back, as in the Node server.
func TestHomeSpelling(t *testing.T) {
	w := tree(t, "home folder with a long name/.claude/.credentials.json", "home folder with a long name/.codex/auth.json")
	long := filepath.Join(w, "home folder with a long name")
	for _, home := range []string{long, strings.ToUpper(long), shortName(t, long)} {
		if _, err := os.Stat(home); err != nil {
			continue // a case-sensitive folder
		}
		file := filepath.Join(home, ".claude", ".credentials.json")
		if !IsAllowedPath("claude-credentials", file, adapters.Env{Home: home}) || !IsAllowedPath("codex-auth", filepath.Join(home, ".codex", "auth.json"), adapters.Env{Home: home}) {
			t.Errorf("home %s: the login is refused", home)
		}
		if err := AssertClaudeCredentialsWritable(file, home); err != nil {
			t.Errorf("home %s: %v", home, err)
		}
	}
}

func TestWindowsPathForms(t *testing.T) {
	w := tree(t, "home/.claude/projects/p/a.jsonl", "home/.gemini/antigravity/brain/credentials-of-somebody.json", "home/repo/.git/HEAD")
	home := filepath.Join(w, "home")
	env := adapters.Env{Home: home, Platform: "win32"}
	a := filepath.Join(home, ".claude", "projects", "p", "a.jsonl")
	for _, p := range []string{a + ":other", a + "::$DATA", `\\?\` + filepath.Join(home, ".claude", "projects", "p", "x.key"), filepath.VolumeName(a) + "a.jsonl", `\\localhost\none\a.jsonl`} {
		if IsAllowedPath("claude", p, env) {
			t.Errorf("%s is allowed", p)
		}
	}
	for _, p := range []string{filepath.Join(home, "repo", ".git", "HEAD:x"), filepath.Join(home, "repo", ".git", "config")} {
		if IsAllowedPath("project-git", p, env) {
			t.Errorf("%s is allowed", p)
		}
	}
	secret := filepath.Join(home, ".gemini", "antigravity", "brain", "credentials-of-somebody.json")
	if IsAllowedPath("agy", secret, env) {
		t.Error("a credentials file is allowed")
	}
	if s := shortName(t, secret); IsAllowedPath("agy", s, env) {
		t.Errorf("a credentials file is allowed by its short name %s", filepath.Base(s))
	}
}
