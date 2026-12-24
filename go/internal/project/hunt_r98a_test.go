package project

import (
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// R98-A3: a folder on a disk that does not answer must not hold up the caller, and only that folder is affected.
func TestReadsThatDoNotAnswerAreGivenUp(t *testing.T) {
	gate := make(chan struct{})
	dead := filepath.Join(t.TempDir(), "dead")
	live := filepath.Join(t.TempDir(), "live")
	r := New(Options{
		Guard: func(string, string) error { return nil },
		Wait:  50 * time.Millisecond,
		Now:   func() float64 { return 1000 },
		Stat: func(p string) (StatInfo, error) {
			if strings.HasPrefix(p, dead) {
				<-gate
			}
			if p == filepath.Join(live, ".git") || p == filepath.Join(dead, ".git") {
				return StatInfo{IsDir: true}, nil
			}
			return StatInfo{}, fs.ErrNotExist
		},
		ReadFile: func(p string, _ int) (string, error) {
			if strings.HasPrefix(p, dead) {
				<-gate
			}
			return "ref: refs/heads/main\n", nil
		},
	})
	run := func(cwd string) *Project {
		t.Helper()
		ch := make(chan *Project, 1)
		go func() {
			p := r.ResolveProject(cwd)
			r.ResolveBranch(p.Root, "")
			r.ReadReflog(p.Root)
			r.Reachable(cwd)
			ch <- p
		}()
		select {
		case p := <-ch:
			return p
		case <-time.After(5 * time.Second):
			close(gate)
			t.Fatal("the caller waits for a disk that does not answer")
			return nil
		}
	}
	sub := filepath.Join(dead, "pkg")
	if p := run(sub); p.Root != sub || !p.Unsure {
		t.Errorf("dead folder: %+v", p)
	}
	if p := run(filepath.Join(live, "pkg")); p.Root != live || p.Unsure {
		t.Errorf("live folder: %+v", p)
	}
	close(gate)
	for i := 0; ; i++ {
		r.stuckMu.Lock()
		n := len(r.stuck)
		r.stuckMu.Unlock()
		if n == 0 {
			break
		}
		if i > 500 {
			t.Fatalf("%d reads are still marked as stuck", n)
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.projects.Set(sub, Project{}, -projectTTLMs) // expired
	if p := run(sub); p.Root != dead || p.Unsure {
		t.Errorf("answering again: %+v", p)
	}
}
