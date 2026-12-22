package hidden

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// R100-D4, Windows: another program holds hidden.json for a moment when Kulis starts.
func TestHiddenConfigHeldAtStart(t *testing.T) {
	p := filepath.Join(t.TempDir(), "hidden.json")
	if err := os.WriteFile(p, []byte(`["private"]`), 0o600); err != nil {
		t.Fatal(err)
	}
	name, err := syscall.UTF16PtrFromString(p)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	// A lock on the content stops every reader; an open without sharing does not, for an account that may make backups.
	var o syscall.Overlapped
	if r, _, err := syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx").Call(uintptr(h), 2, 0, 1<<20, 0, uintptr(unsafe.Pointer(&o))); r == 0 {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(p); err == nil {
		t.Fatal("the lock does not stop reads")
	}
	time.AfterFunc(150*time.Millisecond, func() { syscall.CloseHandle(h) })
	if r := LoadConfig(LoadOptions{OverridePath: p}); r.Error != "" || len(r.Config.Projects) != 1 {
		t.Fatalf("nothing is hidden: %+v", r)
	}
}
