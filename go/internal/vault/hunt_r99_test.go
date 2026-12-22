package vault

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// gateFS lets a test hold or fail folder listings.
type gateFS struct {
	OSFS
	readDir func(p string) ([]DirEntry, error)
}

func (g *gateFS) ReadDir(p string) ([]DirEntry, error) { return g.readDir(p) }

// R99-B1: while a build ran, everybody but its starter was handed the index from before the change, under the new rev.
func TestEveryCallerGetsTheNewIndex(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "# A", "b.md": "# B"})
	var gate atomic.Pointer[chan struct{}]
	g := &gateFS{}
	g.readDir = func(p string) ([]DirEntry, error) {
		if c := gate.Load(); c != nil {
			<-*c
		}
		return OSFS{}.ReadDir(p)
	}
	v := New(Options{Root: root, FS: g, HidePrivate: true})
	eq(t, "before", nodeIDs(t, v), []string{"a.md", "b.md"})
	write(t, filepath.Join(root, "b.md"), "---\nprivate: true\n---\n# B")
	hold := make(chan struct{})
	gate.Store(&hold)
	v.Invalidate(nil)
	var wg sync.WaitGroup
	got := make([]string, 6)
	for i := range got {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ix, err := v.Index()
			if err != nil {
				got[i] = err.Error()
				return
			}
			got[i] = fmt.Sprint(ix["rev"])
			for _, n := range ix["nodes"].([]Node) {
				got[i] += " " + n.ID
			}
		}()
		time.Sleep(10 * time.Millisecond)
	}
	close(hold)
	wg.Wait()
	for i, s := range got {
		if s != "1 a.md" {
			t.Errorf("caller %d got %q", i, s)
		}
	}
}

// R99-B2: titles, aliases and link targets were substrings that kept the text of every note in memory.
func TestIndexDoesNotKeepNoteTexts(t *testing.T) {
	const notes, size = 100, 900 << 10
	files := map[string]string{}
	body := "see [[note 1]]\n" + strings.Repeat("lorem ipsum dolor sit amet\n", size/27)
	for i := 0; i < notes; i++ {
		files[fmt.Sprintf("note %d.md", i)] = fmt.Sprintf("---\naliases: [alias number %d]\n---\n# A title for %d\n", i, i) + body
	}
	_, root := mk(t, files)
	files = nil
	heap := func() int64 {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := heap()
	v := New(Options{Root: root})
	if n := len(nodeIDs(t, v)); n != notes {
		t.Fatalf("%d notes", n)
	}
	if grown := heap() - before; grown > 40<<20 {
		t.Errorf("the index of %d MB of notes holds %d MB", notes*size>>20, grown>>20)
	}
	runtime.KeepAlive(v)
}

// R99-B3: an edit that keeps size and mtime was never seen (the reference drops the parse of every reported path).
func TestEditKeepingSizeAndTimeIsSeen(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("no change time on this platform")
	}
	_, root := mk(t, map[string]string{"a.md": "---\nprivate: 0\n---\nx"})
	f := filepath.Join(root, "a.md")
	old := time.Unix(1_700_000_000, 0)
	if err := os.Chtimes(f, old, old); err != nil {
		t.Fatal(err)
	}
	v := New(Options{Root: root, HidePrivate: true})
	log := newRevLog()
	w := fastWatch(root, v, log)
	defer w.Stop()
	time.Sleep(100 * time.Millisecond)
	eq(t, "before", len(nodeIDs(t, v)), 1)
	write(t, f, "---\nprivate: 1\n---\nx")
	if err := os.Chtimes(f, old, old); err != nil {
		t.Fatal(err)
	}
	if !log.waitOne(t, 5*time.Second) {
		t.Error("the edit was not noticed")
	}
	v.Invalidate(nil)
	eq(t, "after", len(nodeIDs(t, v)), 0)
}

// R99-B4: the server answers before the watcher starts; a change between the first index and the first poll was lost.
func TestChangeBeforeTheFirstPollIsReported(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x"})
	v := New(Options{Root: root, HidePrivate: true})
	eq(t, "before", nodeIDs(t, v), []string{"a.md"})
	write(t, filepath.Join(root, "a.md"), "---\nprivate: true\n---\nx")
	log := newRevLog()
	w := fastWatch(root, v, log)
	defer w.Stop()
	if !log.waitOne(t, 5*time.Second) {
		t.Fatal("the change was not reported")
	}
	eq(t, "after", len(nodeIDs(t, v)), 0)
}

// R99-B5: Stop waited for a folder listing without a limit, and the history is saved after it.
func TestStopDoesNotWaitForADeadFolder(t *testing.T) {
	gate, in := make(chan struct{}), make(chan struct{})
	defer close(gate)
	var once sync.Once
	w := NewWatcher(WatchOptions{Root: t.TempDir(), Vault: &fakeVault{}, readDir: func(string) ([]os.DirEntry, error) {
		once.Do(func() { close(in) })
		<-gate
		return nil, errors.New("gone")
	}})
	<-in
	done := make(chan struct{})
	go func() { w.Stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Stop hangs")
	}
}

// R99-B6: a listing that takes longer than the poll interval was repeated without a break.
func TestSlowListingIsRepeatedLessOften(t *testing.T) {
	var n atomic.Int32
	w := NewWatcher(WatchOptions{Root: t.TempDir(), Vault: &fakeVault{}, PollInterval: 10 * time.Millisecond, readDir: func(string) ([]os.DirEntry, error) {
		n.Add(1)
		time.Sleep(50 * time.Millisecond)
		return nil, nil
	}})
	defer w.Stop()
	time.Sleep(800 * time.Millisecond)
	if got := n.Load(); got < 1 || got > 3 {
		t.Errorf("%d listings of 50 ms in 800 ms", got)
	}
}

// R99-B7: the names of private notes were forgotten when a note went away or its folder could not be listed.
func TestPrivacyViewKnowsWhatItMisses(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "x", "d/Plan.md": "---\nprivate: true\n---\nx"})
	var broken atomic.Bool
	g := &gateFS{}
	g.readDir = func(p string) ([]DirEntry, error) {
		if broken.Load() && filepath.Base(p) == "d" {
			return nil, errors.New("denied")
		}
		return OSFS{}.ReadDir(p)
	}
	v := New(Options{Root: root, FS: g, HidePrivate: true})
	view := func() *PrivacyView {
		t.Helper()
		v.Invalidate(nil)
		pv, err := v.PrivacyView()
		if err != nil {
			t.Fatal(err)
		}
		return pv
	}
	if pv := view(); pv.Truncated || !pv.HiddenNames["plan.md"] {
		t.Fatalf("complete view: %+v", pv)
	}
	broken.Store(true)
	if pv := view(); !pv.Truncated {
		t.Error("an unreadable folder counts as complete")
	}
	broken.Store(false)
	if err := os.RemoveAll(filepath.Join(root, "d")); err != nil {
		t.Fatal(err)
	}
	if pv := view(); pv.Truncated || !pv.HiddenNames["plan.md"] {
		t.Errorf("after the delete: %+v", pv)
	}
	write(t, filepath.Join(root, "Plan.md"), "public now")
	if pv := view(); pv.HiddenNames["plan.md"] || !pv.IDs["Plan.md"] {
		t.Errorf("after it came back as a public note: %+v", pv)
	}
}

// R99-B8: a character written as two \u escapes became two replacement characters.
func TestSurrogatePairInFrontmatter(t *testing.T) {
	fm := ParseFrontmatter("---\ntitle: \"\\ud83d\\ude00 plan\"\nx: \"\\ud83d\"\n---\n")
	if got, _ := fm.Get("title"); got != "\U0001f600 plan" {
		t.Errorf("title %q", got)
	}
	if got, _ := fm.Get("x"); got != "\ufffd" {
		t.Errorf("lone half %q", got)
	}
}
