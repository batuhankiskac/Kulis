package hidden

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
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
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(150*time.Millisecond, func() { syscall.CloseHandle(h) })
	if r := LoadConfig(LoadOptions{OverridePath: p}); r.Error != "" || len(r.Config.Projects) != 1 {
		t.Fatalf("nothing is hidden: %+v", r)
	}
}
