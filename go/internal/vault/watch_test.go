package vault

// Watcher tests adapted from test/vault-watch.test.js and the R54/R55/R56/R57 watcher cases of
// test/bughunt-r25.test.js to the polling design (see watch.go).

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type fakeVault struct {
	mu    sync.Mutex
	rev   int
	calls int
	panic bool
}

func (f *fakeVault) Invalidate(paths []string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.panic {
		panic("boom")
	}
	f.calls++
	f.rev++
	return f.rev
}

type revLog struct {
	mu   sync.Mutex
	got  []map[string]any
	wait chan struct{}
}

func newRevLog() *revLog { return &revLog{wait: make(chan struct{}, 100)} }

func (r *revLog) on(p map[string]any) {
	r.mu.Lock()
	r.got = append(r.got, p)
	r.mu.Unlock()
	r.wait <- struct{}{}
}

func (r *revLog) n() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.got)
}

func (r *revLog) waitOne(t *testing.T, d time.Duration) bool {
	t.Helper()
	select {
	case <-r.wait:
		return true
	case <-time.After(d):
		return false
	}
}

func fastWatch(root string, v Invalidator, log *revLog) *Watcher {
	return NewWatcher(WatchOptions{Root: root, Vault: v, OnRev: log.on, PollInterval: 20 * time.Millisecond, Debounce: 40 * time.Millisecond})
}

func TestWatcherDebouncesABurst(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "first"})
	fv := &fakeVault{}
	log := newRevLog()
	w := NewWatcher(WatchOptions{Root: root, Vault: fv, OnRev: log.on, PollInterval: 20 * time.Millisecond, Debounce: 200 * time.Millisecond})
	defer w.Stop()
	time.Sleep(60 * time.Millisecond)
	for i := 0; i < 3; i++ {
		write(t, filepath.Join(root, "dir", "b.md"), string(rune('a'+i))+" changed")
		write(t, filepath.Join(root, "a.md"), "first changed "+string(rune('a'+i)))
		time.Sleep(25 * time.Millisecond)
	}
	if !log.waitOne(t, 3*time.Second) {
		t.Fatal("no rev")
	}
	time.Sleep(400 * time.Millisecond)
	if n := log.n(); n != 1 {
		t.Errorf("revs %d, want one per burst", n)
	}
	log.mu.Lock()
	p := log.got[0]
	log.mu.Unlock()
	if len(p) != 1 || p["rev"] != 1 {
		t.Errorf("payload %v", p)
	}
	write(t, filepath.Join(root, "c.md"), "new")
	if !log.waitOne(t, 3*time.Second) {
		t.Fatal("second burst")
	}
	if log.got[1]["rev"] != 2 {
		t.Error(log.got[1])
	}
}

func TestWatcherIgnoresDotPathsAndOtherFiles(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x", ".obsidian/w.json": "{}", "dir/keep.md": "x"})
	log := newRevLog()
	w := fastWatch(root, &fakeVault{}, log)
	defer w.Stop()
	time.Sleep(60 * time.Millisecond)
	write(t, filepath.Join(root, ".obsidian", "workspace.json"), "{1}")
	write(t, filepath.Join(root, "dir", ".hidden.md"), "x")
	write(t, filepath.Join(root, "node_modules", "p", "r.md"), "x")
	write(t, filepath.Join(root, "notes.txt"), "x")
	if log.waitOne(t, 300*time.Millisecond) {
		t.Error("ignored paths fired")
	}
}

func TestWatcherStop(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x"})
	log := newRevLog()
	w := NewWatcher(WatchOptions{Root: root, Vault: &fakeVault{}, OnRev: log.on, PollInterval: 10 * time.Millisecond, Debounce: 150 * time.Millisecond})
	time.Sleep(40 * time.Millisecond)
	write(t, filepath.Join(root, "a.md"), "changed")
	time.Sleep(60 * time.Millisecond) // the change is seen, the notification is pending
	w.Stop()
	w.Stop()
	write(t, filepath.Join(root, "b.md"), "more")
	if log.waitOne(t, 400*time.Millisecond) {
		t.Error("notified after Stop")
	}
}

func TestWatcherSwallowsErrors(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x"})
	log := newRevLog()
	fv := &fakeVault{panic: true}
	w := NewWatcher(WatchOptions{Root: root, Vault: fv, OnRev: func(map[string]any) { panic("consumer") }, PollInterval: 10 * time.Millisecond, Debounce: 10 * time.Millisecond})
	time.Sleep(30 * time.Millisecond)
	write(t, filepath.Join(root, "a.md"), "changed")
	time.Sleep(100 * time.Millisecond)
	fv.mu.Lock()
	fv.panic = false
	fv.mu.Unlock()
	write(t, filepath.Join(root, "b.md"), "new")
	calls := 0
	for i := 0; i < 250 && calls == 0; i++ { // polls are further apart after a slow listing
		time.Sleep(20 * time.Millisecond)
		fv.mu.Lock()
		calls = fv.calls
		fv.mu.Unlock()
	}
	w.Stop()
	if calls == 0 {
		t.Error("watcher stopped working after a panic")
	}
	_ = log
	// A missing root never panics either.
	NewWatcher(WatchOptions{Root: filepath.Join(root, "missing"), Vault: &fakeVault{}, PollInterval: 5 * time.Millisecond}).Stop()
}

func TestWatcherRootRecreated(t *testing.T) {
	base, root := mk(t, map[string]string{"a.md": "x"})
	log := newRevLog()
	w := fastWatch(root, &fakeVault{}, log)
	defer w.Stop()
	time.Sleep(60 * time.Millisecond)
	if err := os.Rename(root, filepath.Join(base, "old")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(root, "a.md"), "y")
	if !log.waitOne(t, 3*time.Second) {
		t.Fatal("a swapped root was not noticed")
	}
}

func TestWatcherWithVault(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "first PINEAPPLE-77"})
	v := New(Options{Root: root})
	v.Index()
	log := newRevLog()
	w := fastWatch(root, v, log)
	defer w.Stop()
	time.Sleep(60 * time.Millisecond)
	write(t, filepath.Join(root, "b.md"), "# Bee\nsecond")
	if !log.waitOne(t, 3*time.Second) {
		t.Fatal("no rev")
	}
	eq(t, "ids", nodeIDs(t, v), []string{"a.md", "b.md"})
	log.mu.Lock()
	defer log.mu.Unlock()
	if len(log.got[0]) != 1 {
		t.Error(log.got[0])
	}
}
