package project

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"kulis/internal/harness"
	"kulis/internal/safe"
)

func repo(t *testing.T) (w, dir string) {
	t.Helper()
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir = filepath.Join(w, "work", "alpha")
	for _, d := range []string{filepath.Join(dir, ".git"), filepath.Join(dir, "src")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".git", "HEAD"), []byte("ref: refs/heads/topic\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return w, dir
}

// R100-D1, Windows: the repository of a folder below a junction was not found, so the sub-folder became the project.
func TestProjectBelowAJunction(t *testing.T) {
	w, _ := repo(t)
	j := filepath.Join(w, "dev")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", j, filepath.Join(w, "work")).CombinedOutput(); err != nil {
		t.Skipf("no junctions here: %v %s", err, out)
	}
	r := New(Options{Env: harness.Env{Home: w}})
	p := r.ResolveProject(filepath.Join(j, "alpha", "src"))
	if p == nil || p.Name != "alpha" {
		t.Fatalf("project: %+v", p)
	}
	if b, _ := r.ResolveBranch(p.Root, ""); b != "topic" {
		t.Fatalf("branch: %q", b)
	}
}

// R100-D3, D8, Windows: one folder in the forms agents report it is one project.
func TestProjectPathForms(t *testing.T) {
	w, dir := repo(t)
	r := New(Options{Env: harness.Env{Home: w}})
	want := r.ResolveProject(dir)
	if want == nil || want.Name != "alpha" {
		t.Fatalf("project: %+v", want)
	}
	for _, c := range []string{`\\?\` + dir + `\src`, filepath.ToSlash(dir) + "/src", dir + `\`} {
		if p := r.ResolveProject(c); p == nil || p.Key != want.Key {
			t.Errorf("%s: %+v, want %s", c, p, want.Key)
		}
	}
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if p := r.ResolveProject("/none/alpha"); p == nil || p.Key != MakeProject(filepath.VolumeName(wd)+`\none\alpha`).Key {
		t.Errorf("a path without a drive: %+v", p)
	}
}

// R100-D5, Windows: git replaces HEAD by a rename, which must work while it is read here.
func TestHeadCanBeReplacedWhileOpen(t *testing.T) {
	_, dir := repo(t)
	head := filepath.Join(dir, ".git", "HEAD")
	f, err := safe.OpenNoFollow(head)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := os.WriteFile(head+".lock", []byte("ref: refs/heads/other\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// In two steps: whether one rename may replace an open file depends on the Windows version.
	for _, m := range [][2]string{{head, head + ".old"}, {head + ".lock", head}} {
		if err := os.Rename(m[0], m[1]); err != nil {
			t.Fatalf("git cannot switch branches: %v", err)
		}
	}
	if b, err := safe.ReadShared(head); err != nil || string(b) != "ref: refs/heads/other\n" {
		t.Fatalf("%q %v", b, err)
	}
}
