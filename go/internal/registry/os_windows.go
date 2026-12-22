//go:build windows

package registry

import (
	"fmt"
	"io/fs"
	"syscall"
)

// fileIdentity is volume:file index and the creation time. The time alone is not enough: Windows gives a file that takes
// the name of one deleted a moment ago the creation time of the old one.
func fileIdentity(path string, _ fs.FileInfo) (string, float64) {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return "", 0
	}
	h, err := syscall.CreateFile(name, 0, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil,
		syscall.OPEN_EXISTING, syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", 0
	}
	defer syscall.CloseHandle(h)
	var d syscall.ByHandleFileInformation
	if syscall.GetFileInformationByHandle(h, &d) != nil {
		return "", 0
	}
	return fmt.Sprintf("%d:%d:%d", d.VolumeSerialNumber, d.FileIndexHigh, d.FileIndexLow), float64(d.CreationTime.Nanoseconds()) / 1e6
}
