package vault

import (
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// flakyFS fails like a process that is out of file handles.
type flakyFS struct {
	OSFS
	noPath, noDir atomic.Bool
}

var errTooManyFiles = errors.New("too many open files")

func (f *flakyFS) Realpath(p string) (string, error) {
	if f.noPath.Load() && filepath.Ext(p) == ".md" {
		return "", errTooManyFiles
	}
	return f.OSFS.Realpath(p)
}

func (f *flakyFS) ReadDir(p string) ([]DirEntry, error) {
	if f.noDir.Load() && filepath.Base(p) == "sub" {
		return nil, errTooManyFiles
	}
	return f.OSFS.ReadDir(p)
}

// A note whose path could not be resolved for a moment stayed private until its file changed.
func TestNoteIsReadAgainAfterAPassingPathError(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "# A"})
	f := &flakyFS{}
	f.noPath.Store(true)
	v := New(Options{Root: root, FS: f, HidePrivate: true})
	eq(t, "while it fails", len(nodeIDs(t, v)), 0)
	f.noPath.Store(false)
	v.Invalidate(nil)
	eq(t, "after", nodeIDs(t, v), []string{"a.md"})
}

// What could not be read is tried again without any change in the folder, at a growing distance.
func TestUnreadPartsAreTriedAgain(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "# A", "sub/b.md": "# B"})
	f := &flakyFS{}
	f.noDir.Store(true)
	var clock atomic.Int64
	clock.Store(1e12)
	v := New(Options{Root: root, FS: f, HidePrivate: true})
	v.now = func() float64 { return float64(clock.Load()) }
	eq(t, "before the first index", v.RetryDue(), false)
	for _, wait := range []int64{retryStartMs, 2 * retryStartMs} {
		eq(t, "while it fails", nodeIDs(t, v), []string{"a.md"})
		clock.Add(wait - 1)
		eq(t, "too early", v.RetryDue(), false)
		clock.Add(1)
		eq(t, "due", v.RetryDue(), true)
		v.Invalidate(nil)
		eq(t, "not due twice", v.RetryDue(), false)
	}
	nodeIDs(t, v)
	f.noDir.Store(false)
	log := newRevLog()
	w := NewWatcher(WatchOptions{Root: root, Vault: v, OnRev: log.on, PollInterval: 20 * time.Millisecond, Debounce: time.Millisecond})
	defer w.Stop()
	if !log.waitOne(t, 5*time.Second) { // the index is older than the baseline of the watcher
		t.Fatal("no first revision")
	}
	f.noDir.Store(true)
	nodeIDs(t, v)
	rev := v.Rev()
	f.noDir.Store(false)
	clock.Add(retryMaxMs)
	if !log.waitOne(t, 5*time.Second) {
		t.Fatal("the watcher does not ask for the retry")
	}
	eq(t, "after", nodeIDs(t, v), []string{"a.md", "sub/b.md"})
	eq(t, "one new revision", v.Rev(), rev+1)
	clock.Add(retryMaxMs)
	eq(t, "nothing left to retry", v.RetryDue(), false)
}

func TestKnownPrivacyViewDoesNotWait(t *testing.T) {
	_, root := mk(t, map[string]string{"a.md": "# A"})
	hold := make(chan struct{})
	g := &gateFS{readDir: func(p string) ([]DirEntry, error) { <-hold; return OSFS{}.ReadDir(p) }}
	v := New(Options{Root: root, FS: g, HidePrivate: true})
	if v.KnownPrivacyView() != nil || v.KnownPrivacyView() != nil {
		t.Fatal("a view before the vault was read")
	}
	close(hold)
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if pv := v.KnownPrivacyView(); pv != nil {
			eq(t, "visible", pv.IDs["a.md"], true)
			return
		}
		if time.Now().After(end) {
			t.Fatal("asking does not have the vault read")
		}
	}
}
