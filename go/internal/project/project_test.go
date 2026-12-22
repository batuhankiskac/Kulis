package project

// Ports of the original JS test project, the resolver cases of the original JS test repo-commits and R78/R79/R80 of bughunt-r25.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

func R(p string) string { a, _ := filepath.Abs(filepath.FromSlash(p)); return a }

type guardCall struct{ id, p string }

type fakeFS struct {
	dirs   map[string]bool
	files  map[string]string
	stats  int
	reads  [][2]any
	guards []guardCall
}

var errNoEnt = errors.New("ENOENT")

func newFake(dirs []string, files map[string]string) *fakeFS {
	f := &fakeFS{dirs: map[string]bool{}, files: map[string]string{}}
	for _, d := range dirs {
		f.dirs[d] = true
	}
	for k, v := range files {
		f.files[k] = v
	}
	return f
}

func (f *fakeFS) opts(now func() float64) Options {
	if now == nil {
		now = func() float64 { return 0 }
	}
	return Options{
		Guard: func(id, p string) error { f.guards = append(f.guards, guardCall{id, p}); return nil },
		Stat: func(p string) (StatInfo, error) {
			f.stats++
			if f.dirs[p] {
				return StatInfo{IsDir: true}, nil
			}
			if _, ok := f.files[p]; ok {
				return StatInfo{IsFile: true}, nil
			}
			return StatInfo{}, errNoEnt
		},
		ReadFile: func(p string, max int) (string, error) {
			f.reads = append(f.reads, [2]any{p, max})
			if t, ok := f.files[p]; ok {
				return t, nil
			}
			return "", errNoEnt
		},
		Now: now,
	}
}

var keyRe = regexp.MustCompile(`^repo#[0-9a-f]{6}$`)

func TestWalkUp(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git"), R("/work/repo"), R("/work/repo/src")}, nil)
	r := New(fs.opts(nil)).ResolveProject(R("/work/repo/src/deep/er"))
	if r == nil || r.Root != R("/work/repo") || r.Name != "repo" || !keyRe.MatchString(r.Key) {
		t.Fatal(r)
	}
}

func TestSameRootSameKey(t *testing.T) {
	fs := newFake([]string{R("/a/app/.git"), R("/b/app/.git")}, nil)
	res := New(fs.opts(nil))
	k1 := res.ResolveProject(R("/a/app/x")).Key
	if res.ResolveProject(R("/a/app/y/z")).Key != k1 {
		t.Fatal("same root")
	}
	k2 := res.ResolveProject(R("/b/app")).Key
	if k1 == k2 || !strings.HasPrefix(k1, "app#") || !strings.HasPrefix(k2, "app#") {
		t.Fatal(k1, k2)
	}
}

func TestGitFileWorktree(t *testing.T) {
	fs := newFake([]string{R("/work/wt/src")}, map[string]string{R("/work/wt/.git"): "gitdir: " + filepath.ToSlash(R("/work/repo/.git/worktrees/wt")) + "\n"})
	r := New(fs.opts(nil)).ResolveProject(R("/work/wt/src"))
	if r.Root != R("/work/wt") || r.Name != "wt" {
		t.Fatal(r)
	}
}

func TestFallbackCwd(t *testing.T) {
	fs := newFake([]string{R("/scratch/thing")}, nil)
	r := New(fs.opts(nil)).ResolveProject(R("/scratch/thing"))
	if r == nil || r.Root != R("/scratch/thing") || r.Name != "thing" || !regexp.MustCompile(`^thing#[0-9a-f]{6}$`).MatchString(r.Key) {
		t.Fatal(r)
	}
}

func TestBranchHint(t *testing.T) {
	fs := newFake(nil, nil)
	if b, ok := New(fs.opts(nil)).ResolveBranch(R("/work/repo"), " hinted/branch "); !ok || b != "hinted/branch" || len(fs.reads) != 0 {
		t.Fatal(b, ok)
	}
}

func TestBranchHead(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/HEAD"): "ref: refs/heads/feature/x\n"})
	if b, _ := New(fs.opts(nil)).ResolveBranch(R("/work/repo"), ""); b != "feature/x" {
		t.Fatal(b)
	}
	sha := "01234567" + "89abcdef01234567" + "89abcdef01234567\n"
	fs2 := newFake([]string{R("/work/d/.git")}, map[string]string{R("/work/d/.git/HEAD"): sha})
	if b, _ := New(fs2.opts(nil)).ResolveBranch(R("/work/d"), ""); b != "@0123456" {
		t.Fatal(b)
	}
}

func TestBranchWorktree(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git/worktrees/wt")}, map[string]string{
		R("/work/wt/.git"): "gitdir: " + filepath.ToSlash(R("/work/repo/.git/worktrees/wt")) + "\n", R("/work/repo/.git/worktrees/wt/HEAD"): "ref: refs/heads/wt-branch\n"})
	if b, _ := New(fs.opts(nil)).ResolveBranch(R("/work/wt"), ""); b != "wt-branch" {
		t.Fatal(b)
	}
}

func TestBranchCache(t *testing.T) {
	tt := 1000.0
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/HEAD"): "ref: refs/heads/one\n"})
	res := New(fs.opts(func() float64 { return tt }))
	if b, _ := res.ResolveBranch(R("/work/repo"), ""); b != "one" {
		t.Fatal(b)
	}
	fs.files[R("/work/repo/.git/HEAD")] = "ref: refs/heads/two\n"
	tt += 29000
	if b, _ := res.ResolveBranch(R("/work/repo"), ""); b != "one" {
		t.Fatal(b)
	}
	tt += 2000
	if b, _ := res.ResolveBranch(R("/work/repo"), ""); b != "two" {
		t.Fatal(b)
	}
}

func TestGuardIDs(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/HEAD"): "ref: refs/heads/m\n"})
	res := New(fs.opts(nil))
	res.ResolveProject(R("/work/repo/a"))
	res.ResolveBranch(R("/work/repo"), "")
	if len(fs.guards) == 0 {
		t.Fatal("no guard")
	}
	for _, g := range fs.guards {
		if g.id != "project-git" {
			t.Fatal(g)
		}
	}
}

func TestDeniedAndBad(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/HEAD"): "ref: refs/heads/m\n"})
	o := fs.opts(nil)
	o.Guard = func(string, string) error { return errors.New("denied") }
	denied := New(o)
	if _, ok := denied.ResolveBranch(R("/work/repo"), ""); ok {
		t.Fatal("denied branch")
	}
	if p := denied.ResolveProject(R("/work/repo")); p == nil || p.Root != R("/work/repo") {
		t.Fatal(p)
	}
	o2 := fs.opts(nil)
	o2.Guard = func(string, string) error { panic("boom") }
	_ = New(o2).ResolveProject(R("/work/repo/x"))
	empty := New(newFake(nil, nil).opts(nil))
	if _, ok := empty.ResolveBranch(R("/nowhere"), ""); ok {
		t.Fatal("nowhere")
	}
	for _, bad := range []string{"", "relative/x", "/has\x00nul"} {
		if empty.ResolveProject(bad) != nil {
			t.Fatal(bad)
		}
		empty.ResolveBranch(bad, "")
	}
	garbage := newFake([]string{R("/g/.git")}, map[string]string{R("/g/.git/HEAD"): "\x00\x01 nonsense"})
	if _, ok := New(garbage.opts(nil)).ResolveBranch(R("/g"), ""); ok {
		t.Fatal("garbage")
	}
}

func TestNoFsAccess(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/HEAD"): "ref: refs/heads/m\n"})
	o := fs.opts(nil)
	o.NoFsAccess = true
	res := New(o)
	r := res.ResolveProject(R("/work/repo/src"))
	if r == nil || r.Name != "src" || res.ResolveProject(R("/work/repo/src")).Key != r.Key {
		t.Fatal(r)
	}
	if b, _ := res.ResolveBranch(R("/work/repo/src"), "h"); b != "h" {
		t.Fatal(b)
	}
	if _, ok := res.ResolveBranch(R("/work/repo/src"), ""); ok {
		t.Fatal("branch read")
	}
	if _, ok := res.ReadReflog(R("/work/repo")); ok {
		t.Fatal("reflog read")
	}
	if fs.stats+len(fs.reads)+len(fs.guards) != 0 {
		t.Fatal("fs touched")
	}
}

func TestLRU500(t *testing.T) {
	var dirs []string
	for i := 0; i < 600; i++ {
		dirs = append(dirs, R(fmt.Sprintf("/w/p%d/.git", i)))
	}
	fs := newFake(dirs, nil)
	res := New(fs.opts(nil))
	res.ResolveProject(R("/w/p0"))
	after := fs.stats
	res.ResolveProject(R("/w/p0"))
	if fs.stats != after {
		t.Fatal("not cached")
	}
	for i := 1; i < 600; i++ {
		res.ResolveProject(R(fmt.Sprintf("/w/p%d", i)))
	}
	before := fs.stats
	again := res.ResolveProject(R("/w/p0"))
	if fs.stats <= before || again.Root != R("/w/p0") {
		t.Fatal("not evicted")
	}
	recent := fs.stats
	res.ResolveProject(R("/w/p599"))
	if fs.stats != recent {
		t.Fatal("recent evicted")
	}
}

func TestMakeProjectDrives(t *testing.T) {
	if MakeProject("C:/Work/Repo").Key != MakeProject("c:/Work/Repo").Key || MakeProject("D:/x/app").Key != MakeProject("d:/x/app").Key {
		t.Fatal("drive case")
	}
	if MakeProject("C:/Work/Repo").Key == MakeProject("C:/Work/Other").Key {
		t.Fatal("collide")
	}
	old := func(root string) string {
		s := sha256.Sum256([]byte(root))
		return filepath.Base(root) + "#" + hex.EncodeToString(s[:])[:6]
	}
	if MakeProject("C:/Work/Repo").Key != old("C:/Work/Repo") || strings.Split(MakeProject("/work/repo").Key, "#")[0] != "repo" {
		t.Fatal("pre-R78 key")
	}
	if MakeProject("c:/").Key != MakeProject("C:/").Key || MakeProject("c:/").Name != MakeProject("C:/").Name || MakeProject("/work/Repo").Name != "Repo" {
		t.Fatal("drive root")
	}
	if p := MakeProject("/"); p.Name != "/" {
		t.Fatal(p)
	}
}

func TestParseHead(t *testing.T) {
	for in, want := range map[string]string{"ref: refs/heads/main\n": "main", "ref: refs/remotes/o/x": "remotes/o/x", "ref: other": "other",
		"ref:": "", "": "", "abcdef1": "@abcdef1", "abc": "", "ref: refs/heads/" + strings.Repeat("b", 300): strings.Repeat("b", 200)} {
		if got := ParseHead(in); got != want {
			t.Errorf("%q: %q want %q", in, got, want)
		}
	}
}

func TestReadReflogCache(t *testing.T) {
	tt := 1000.0
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/HEAD"): "ref: refs/heads/main\n", R("/work/repo/.git/logs/HEAD"): "line1\n"})
	res := New(fs.opts(func() float64 { return tt }))
	res.ResolveProject(R("/work/repo/src"))
	before := len(fs.guards)
	if s, ok := res.ReadReflog(R("/work/repo")); !ok || s != "line1\n" {
		t.Fatal(s)
	}
	intro := fs.guards[before:]
	if len(intro) == 0 {
		t.Fatal("no guard")
	}
	found := false
	for _, g := range intro {
		if g.id != "project-reflog" {
			t.Fatal(g)
		}
		if g.p == R("/work/repo/.git/logs/HEAD") {
			found = true
		}
	}
	lastRead := fs.reads[len(fs.reads)-1]
	if !found || lastRead[0] != R("/work/repo/.git/logs/HEAD") || lastRead[1] != 512*1024 {
		t.Fatal(intro, lastRead)
	}
	fs.files[R("/work/repo/.git/logs/HEAD")] = "line2\n"
	tt += 14999
	if s, _ := res.ReadReflog(R("/work/repo")); s != "line1\n" {
		t.Fatal(s)
	}
	tt += 2
	if s, _ := res.ReadReflog(R("/work/repo")); s != "line2\n" {
		t.Fatal(s)
	}
}

func TestReadReflogWorktree(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git/worktrees/wt"), R("/work/wt")}, map[string]string{
		R("/work/wt/.git"):                          "gitdir: " + filepath.ToSlash(R("/work/repo/.git/worktrees/wt")) + "\n",
		R("/work/repo/.git/worktrees/wt/HEAD"):      "ref: refs/heads/wt\n",
		R("/work/repo/.git/worktrees/wt/logs/HEAD"): "wt-log\n",
	})
	mk := func() *Resolver { return New(fs.opts(func() float64 { return 1 })) }
	rem := mk()
	rem.ResolveProject(R("/work/wt"))
	if s, _ := rem.ReadReflog(R("/work/wt")); s != "wt-log\n" {
		t.Fatal(s)
	}
	if s, _ := mk().ReadReflog(R("/work/wt")); s != "wt-log\n" {
		t.Fatal(s)
	}
}

func TestReadReflogDenied(t *testing.T) {
	fs := newFake([]string{R("/work/repo/.git")}, map[string]string{R("/work/repo/.git/logs/HEAD"): "x\n"})
	o := fs.opts(func() float64 { return 1 })
	o.Guard = func(string, string) error { return errors.New("denied") }
	if _, ok := New(o).ReadReflog(R("/work/repo")); ok {
		t.Fatal("denied")
	}
	o2 := Options{Guard: func(string, string) error { return nil }, ReadFile: func(string, int) (string, error) { panic("boom") },
		Stat: func(string) (StatInfo, error) { return StatInfo{}, errNoEnt }, Now: func() float64 { return 1 }}
	if _, ok := New(o2).ReadReflog(R("/work/repo")); ok {
		t.Fatal("throwing")
	}
	empty := New(fs.opts(func() float64 { return 1 }))
	for _, bad := range []string{"", "relative/path", "/has\x00nul"} {
		if _, ok := empty.ReadReflog(bad); ok {
			t.Fatal(bad)
		}
	}
}

func TestRealFilesystem(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("FIFO and symlink cases are POSIX")
	}
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(repo, ".git", "logs"), 0o755))
	must(os.WriteFile(filepath.Join(repo, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644))
	must(os.WriteFile(filepath.Join(repo, ".git", "logs", "HEAD"), []byte("main-reflog\n"), 0o644))
	res := New(Options{})
	if p := res.ResolveProject(filepath.Join(repo, "src")); p == nil || p.Root != repo {
		t.Fatal(p)
	}
	if s, _ := res.ReadReflog(repo); s != "main-reflog\n" {
		t.Fatal(s)
	}
	if b, _ := res.ResolveBranch(repo, ""); b != "main" {
		t.Fatal(b)
	}

	wt := filepath.Join(root, "wt")
	wtGit := filepath.Join(root, "main", ".git", "worktrees", "wt")
	must(os.MkdirAll(filepath.Join(wtGit, "logs"), 0o755))
	must(os.WriteFile(filepath.Join(wtGit, "HEAD"), []byte("ref: refs/heads/wt\n"), 0o644))
	must(os.WriteFile(filepath.Join(wtGit, "logs", "HEAD"), []byte("wt-reflog\n"), 0o644))
	must(os.MkdirAll(wt, 0o755))
	must(os.WriteFile(filepath.Join(wt, ".git"), []byte("gitdir: "+wtGit+"\n"), 0o644))
	res2 := New(Options{})
	if p := res2.ResolveProject(wt); p == nil || p.Root != wt {
		t.Fatal(p)
	}
	if s, _ := res2.ReadReflog(wt); s != "wt-reflog\n" {
		t.Fatal(s)
	}
	if b, _ := res2.ResolveBranch(wt, ""); b != "wt" {
		t.Fatal(b)
	}

	sym := filepath.Join(root, "sym")
	must(os.MkdirAll(filepath.Join(sym, ".git", "logs"), 0o755))
	must(os.Symlink(filepath.Join(repo, ".git", "logs", "HEAD"), filepath.Join(sym, ".git", "logs", "HEAD")))
	if _, ok := New(Options{}).ReadReflog(sym); ok {
		t.Fatal("symlink leaf read")
	}

	if _, err := exec.LookPath("mkfifo"); err != nil {
		return
	}
	fifoRepo := filepath.Join(root, "fifo")
	must(os.MkdirAll(filepath.Join(fifoRepo, ".git", "logs"), 0o755))
	must(exec.Command("mkfifo", filepath.Join(fifoRepo, ".git", "logs", "HEAD"), filepath.Join(fifoRepo, ".git", "HEAD")).Run())
	done := make(chan bool, 1)
	go func() {
		_, ok1 := New(Options{}).ReadReflog(fifoRepo)
		_, ok2 := New(Options{}).ResolveBranch(fifoRepo, "")
		// R80-03: a no-op guard stands in for a guard that lstat-ed a regular file just before the swap.
		_, ok3 := New(Options{Guard: func(string, string) error { return nil }}).ResolveBranch(fifoRepo, "")
		done <- ok1 || ok2 || ok3
	}()
	select {
	case got := <-done:
		if got {
			t.Fatal("FIFO read")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("FIFO read blocked")
	}
}
