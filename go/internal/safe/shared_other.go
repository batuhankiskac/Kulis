//go:build !windows

package safe

import (
	"os"
	"syscall"
)

// folderAttr is meaningful on Windows only.
func folderAttr(os.FileInfo) bool { return false }

// OpenShared opens a file read-only and non-blocking: a FIFO swapped in for an agent's file must not block open().
// (Sharing matters on Windows only, where an open file is locked against renames.)
func OpenShared(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

// OpenNoFollow is OpenShared for a file that must not be a symbolic link: one swapped in after a check is refused too.
func OpenNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
}

// ReadDir is os.ReadDir: only Windows locks an open folder against renames.
func ReadDir(path string) ([]os.DirEntry, error) { return os.ReadDir(path) }
