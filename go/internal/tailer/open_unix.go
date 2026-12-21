//go:build !windows

package tailer

import (
	"io/fs"
	"os"
	"syscall"
)

// openRO opens read-only and non-blocking: a FIFO swapped in for a transcript must not block open().
func openRO(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

func inodeOf(fi fs.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return uint64(st.Ino)
	}
	return 0
}
