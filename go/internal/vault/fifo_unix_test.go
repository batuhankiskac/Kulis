//go:build unix

package vault

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestFIFOSwapDoesNotBlock(t *testing.T) { // R18-03
	_, root := mk(t, map[string]string{"a.md": "# a\n"})
	p := filepath.Join(root, "a.md")
	var once sync.Once
	fs := &countingFS{lstatFn: func(q string) {
		if strings.HasSuffix(q, "a.md") {
			once.Do(func() { os.Remove(q); syscall.Mkfifo(q, 0o644) })
		}
	}}
	done := make(chan error, 1)
	go func() { _, err := New(Options{Root: root, FS: fs}).Note("a.md"); done <- err }()
	select {
	case err := <-done:
		if code(err) != "not_found" {
			t.Error(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("read blocked on a FIFO")
	}
	_ = p
}
