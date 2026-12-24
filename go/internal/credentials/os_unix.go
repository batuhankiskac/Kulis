//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package credentials

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

// openForRewrite opens p for the in-place rewrite, refusing a symlink at the last component (O_NOFOLLOW).
func openForRewrite(p string) (*os.File, error) {
	return os.OpenFile(p, os.O_RDWR|syscall.O_NOFOLLOW, 0)
}

// canWriteCredentials: the folder is writable (rename-replace) or the file itself is (in place).
func canWriteCredentials(file string) bool {
	const wOK = 2
	return syscall.Access(filepath.Dir(file), wOK) == nil || syscall.Access(file, wOK) == nil
}

// inPlaceOK: does a failed rename-replace leave an in-place write as the way out (busy mount, folder not writable)?
func inPlaceOK(err error) bool {
	for _, e := range []error{syscall.EBUSY, syscall.EXDEV, syscall.EACCES, syscall.EPERM} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}
