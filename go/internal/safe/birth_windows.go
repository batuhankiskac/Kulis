//go:build windows

package safe

import (
	"os"
	"syscall"
)

// BirthtimeMs is the file's birth time (0 when unknown).
func BirthtimeMs(p string) float64 {
	fi, err := os.Stat(p)
	if err != nil {
		return 0
	}
	d, ok := fi.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		return 0
	}
	return float64(d.CreationTime.Nanoseconds()) / 1e6
}
