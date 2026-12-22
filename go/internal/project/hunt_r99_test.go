package project

import (
	"fmt"
	"io/fs"
	"path/filepath"
	"testing"
	"time"
)

// R99-A5: many session folders on one disk that does not answer: the waits must not add up.
func TestManyDeadFoldersDoNotAddUp(t *testing.T) {
	gate := make(chan struct{})
	defer close(gate)
	r := New(Options{
		Guard: func(string, string) error { return nil },
		Wait:  200 * time.Millisecond,
		Stat:  func(string) (StatInfo, error) { <-gate; return StatInfo{}, fs.ErrNotExist },
	})
	dir := t.TempDir()
	start := time.Now()
	for i := 0; i < 100; i++ {
		cwd := filepath.Join(dir, fmt.Sprint("p", i))
		if p := r.ResolveProject(cwd); p == nil || !p.Unsure {
			t.Fatalf("%+v", p)
		}
		r.Reachable(cwd)
	}
	if d := time.Since(start); d > 8*time.Second {
		t.Fatalf("100 folders took %v", d)
	}
}
