package desktop

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// R99-D1, Windows: the lock file counts only while a browser holds it open.
func TestProfileInUseWindows(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "lockfile")
	if profileInUse(dir) {
		t.Fatal("a profile without a lock is in use")
	}
	if err := os.WriteFile(p, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if profileInUse(dir) {
		t.Fatal("a lock file nobody holds counts")
	}
	name, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_WRITE, syscall.FILE_SHARE_READ, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h)
	if !profileInUse(dir) {
		t.Fatal("a held lock file does not count")
	}
}
