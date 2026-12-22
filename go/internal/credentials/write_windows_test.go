package credentials

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// Windows refuses a rename over a file another program holds open: the refreshed login must then be written in place
// (as the Node server does), or it is lost with the process and the claude CLI is logged out.
func TestWriteWhileAnotherProgramHoldsTheFileOpen(t *testing.T) {
	// The long form: the CI temp folder is an 8.3 path, which the write guard refuses like a symlink.
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, ".credentials.json")
	if err := os.WriteFile(file, []byte(`{"claudeAiOauth":{"refreshToken":"old"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := syscall.UTF16PtrFromString(file)
	if err != nil {
		t.Fatal(err)
	}
	// Shared for reading and writing but not for deletion, as most programs open files.
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h)
	want := `{"claudeAiOauth":{"refreshToken":"new"}}`
	if !writeCredentialsFile(want, home) {
		t.Fatal("the login was not written")
	}
	if b, _ := os.ReadFile(file); string(b) != want {
		t.Fatalf("content: %s", b)
	}
}
