//go:build windows

package registry

import (
	"os"
	"syscall"
)

// openRO opens read-only and lets the agent rename or delete the file while it is open here, as Node does.
// os.Open leaves FILE_SHARE_DELETE out, so an agent's atomic replace or cleanup would fail while Kulis reads.
func openRO(path string) (*os.File, error) {
	if name, err := syscall.UTF16PtrFromString(path); err == nil {
		h, err := syscall.CreateFile(name, syscall.GENERIC_READ,
			syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil,
			syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
		if err == nil {
			return os.NewFile(uintptr(h), path), nil
		}
	}
	return os.Open(path) // directories, over-long paths, and the usual error values
}
