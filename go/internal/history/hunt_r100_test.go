package history

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const oldArchive = `{"v":1,"savedAt":1,"stats":{"days":{"2020-01-01":{"x":1}}},"limits":null}`

// unreadableDir makes looking at the history file fail with something other than "not there"; the returned function puts
// a good folder in its place.
func unreadableDir(t *testing.T) (home string, repair func()) {
	home = t.TempDir()
	dir := filepath.Dir(Path(home))
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dir, dir); err != nil { // a link to itself
		t.Skip("no symlinks here")
	}
	if _, err := os.Lstat(Path(home)); err == nil || os.IsNotExist(err) {
		t.Skip("a link loop reads as a missing file here")
	}
	return home, func() {
		os.Remove(dir)
		os.MkdirAll(dir, 0o700)
		os.WriteFile(Path(home)+".new", []byte(oldArchive), 0o600)
		os.Rename(Path(home)+".new", Path(home))
	}
}

// R100-D4: a history that could not be read at the start but can be at the first save was overwritten, and with it every
// day older than the scan window. It is kept aside.
func TestHistoryUnreadableAtStartIsKept(t *testing.T) {
	home, repair := unreadableDir(t)
	h := New(home, func() float64 { return 7 })
	if h.Load(); h.Status()["reason"] != "unreadable" {
		t.Fatalf("status %v", h.Status())
	}
	repair()
	if !h.Save(Section{"stats", map[string]any{}}) {
		t.Fatal("not saved")
	}
	b, _ := os.ReadFile(Path(home) + ".bad-7")
	if !strings.Contains(string(b), "2020-01-01") {
		t.Fatalf("the old archive is gone: %q %v", b, h.Status())
	}
}

// R100-D4: a problem that passes within a moment costs nothing.
func TestHistoryBusyAtStartIsReadAgain(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("see TestHistoryHeldAtStart")
	}
	home, _ := unreadableDir(t)
	dir, good := filepath.Dir(Path(home)), t.TempDir()
	if err := os.WriteFile(filepath.Join(good, fileName), []byte(oldArchive), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(good, dir+".new"); err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(100*time.Millisecond, func() { os.Rename(dir+".new", dir) }) // in one step
	h := New(home, nil)
	if s := h.Load(); s.Sections["stats"] == nil || h.Status()["state"] != "ok" {
		t.Fatalf("not loaded: %v", h.Status())
	}
}
