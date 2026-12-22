//go:build !windows

package registry

import (
	"fmt"
	"io/fs"
	"os"
	"syscall"
)

func openRO(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

// fileIdentity is dev:ino and, where the platform reports one, the birth time (0 when unknown).
func fileIdentity(_ string, fi fs.FileInfo) (string, float64) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return "", 0
	}
	return fmt.Sprintf("%d:%d", uint64(st.Dev), uint64(st.Ino)), birthOf(st)
}
