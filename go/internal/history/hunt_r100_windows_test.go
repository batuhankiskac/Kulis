package history

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// hold opens p like another program would, with the given sharing, until the returned function is called.
func hold(t *testing.T, p string, share uint32) func() {
	t.Helper()
	h := openAs(t, p, share)
	return func() { syscall.CloseHandle(h) }
}
func openAs(t *testing.T, p string, share uint32) syscall.Handle {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, share, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// lock is hold with a lock on the content: reading fails for everybody. An open without sharing does not stop the reads
// of an account that may make backups, as on CI.
func lock(t *testing.T, p string) func() {
	t.Helper()
	h := openAs(t, p, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE)
	var o syscall.Overlapped
	const exclusive = 2
	if r, _, err := syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx").Call(uintptr(h), exclusive, 0, 1<<20, 0, uintptr(unsafe.Pointer(&o))); r == 0 {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(p); err == nil {
		t.Fatal("the lock does not stop reads")
	}
	return func() { syscall.CloseHandle(h) }
}

func seed(t *testing.T) string {
	home, err := filepath.EvalSymlinks(t.TempDir()) // the short name of the user folder is refused for writing
	if err != nil {
		t.Fatal(err)
	}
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
	release := lock(t, Path(home))
	time.AfterFunc(150*time.Millisecond, release)
	h := New(home, nil)
	if s := h.Load(); s.Sections["stats"] == nil || h.Status()["state"] != "ok" {
		t.Fatalf("not loaded: %v", h.Status())
	}

	release = lock(t, Path(home))
	h = New(home, func() float64 { return 7 })
	h.Load()
	release()
	if h.Status()["reason"] != "unreadable" {
		t.Fatalf("status %v", h.Status())
	}
	if !h.Save(Section{"stats", map[string]any{}}) {
		t.Fatal("not saved")
	}
	if b, _ := os.ReadFile(Path(home) + ".bad-7"); string(b) != oldArchive {
		t.Fatalf("the old archive is gone: %q", b)
	}
}

// R100-D5, Windows: a scanner or a backup has the file open for a moment during the last save.
func TestSaveWhileAnotherProgramReadsTheFile(t *testing.T) {
	home := seed(t)
	h := New(home, func() float64 { return 7 })
	h.Load()
	release := hold(t, Path(home), syscall.FILE_SHARE_READ)
	time.AfterFunc(150*time.Millisecond, release)
	if !h.Save(Section{"stats", map[string]any{"days": map[string]any{"2021-01-01": map[string]any{"x": 1.0}}}}) {
		t.Fatalf("the save is lost: %v", h.Status())
	}
	if ents, _ := os.ReadDir(filepath.Dir(Path(home))); len(ents) != 1 {
		t.Fatalf("files left: %v", ents)
	}
}
