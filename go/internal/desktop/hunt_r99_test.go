//go:build !windows

package desktop

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// R99-D1: a second window with a server of its own is handed to the browser that is already open; the wait for its end
// must cover that browser.
func TestWaitProfileFree(t *testing.T) {
	home := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", "")
	dir := WindowProfileDir(home)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if profileInUse(dir) {
		t.Fatal("a profile without a lock is in use")
	}
	browser := exec.Command("sleep", "60")
	if err := browser.Start(); err != nil {
		t.Skip("no sleep command")
	}
	defer func() { _ = browser.Process.Kill() }()
	if err := os.Symlink("demo-host-"+strconv.Itoa(browser.Process.Pid), filepath.Join(dir, "SingletonLock")); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { WaitProfileFree(home); close(done) }()
	select {
	case <-done:
		t.Fatal("the running browser was ignored")
	case <-time.After(300 * time.Millisecond):
	}
	// Killed: the lock stays behind, but its owner is gone.
	_ = browser.Process.Kill()
	_ = browser.Wait()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("a lock without its browser still counts")
	}
}
