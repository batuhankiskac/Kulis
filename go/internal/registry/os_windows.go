//go:build windows

package registry

import (
	"fmt"
	"io/fs"
	"syscall"
)

func fileIdentity(fi fs.FileInfo) (string, float64) {
	if d, ok := fi.Sys().(*syscall.Win32FileAttributeData); ok {
		b := float64(d.CreationTime.Nanoseconds()) / 1e6
		return fmt.Sprintf("c%v", b), b
	}
	return "", 0
}
