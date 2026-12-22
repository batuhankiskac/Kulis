package history

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// hold opens p like another program would, with the given sharing, until the returned function is called.
func hold(t *testing.T, p string, share uint32) func() {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, share, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() { syscall.CloseHandle(h) }
}

func seed(t *testing.T) string {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Dir(Path(home)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(Path(home), []byte(oldArchive), 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

// R100-D4, Windows: another program holds the file for itself when Kulis starts.
func TestHistoryHeldAtStart(t *testing.T) {
	home := seed(t)
	release := hold(t, Path(home), 0)
	time.AfterFunc(150*time.Millisecond, release)
	h := New(home, nil)
	if s := h.Load(); s.Stats == nil || h.Status()["state"] != "ok" {
		t.Fatalf("not loaded: %v", h.Status())
	}

	release = hold(t, Path(home), 0)
	h = New(home, func() float64 { return 7 })
	h.Load()
	release()
	if h.Status()["reason"] != "unreadable" {
		t.Fatalf("status %v", h.Status())
	}
	if !h.Save(Data{Stats: map[string]any{}}) {
		t.Fatal("not saved")
	}
	if b, _ := os.ReadFile(Path(home) + ".bad-7"); string(b) != oldArchive {
		t.Fatalf("the old archive is gone: %q", b)
	}
}

// R100-D5, Windows: a scanner or a backup has the file open for a moment during the last save.
func TestSaveWhileAnotherProgramReadsTheFile(t *testing.T) {
	home := seed(t)
	h := New(home, nil)
	h.Load()
	release := hold(t, Path(home), syscall.FILE_SHARE_READ)
	time.AfterFunc(150*time.Millisecond, release)
	if !h.Save(Data{Stats: map[string]any{"days": map[string]any{"2021-01-01": map[string]any{"x": 1.0}}}}) {
		t.Fatalf("the save is lost: %v", h.Status())
	}
	if ents, _ := os.ReadDir(filepath.Dir(Path(home))); len(ents) != 1 {
		t.Fatalf("files left: %v", ents)
	}
}
