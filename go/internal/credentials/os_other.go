//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly)

package credentials

import (
	"errors"
	"os"
	"syscall"

	"kulis/internal/safe"
)

const readFlags = 0

// openNoFollow refuses a symlink (checked with Lstat: no O_NOFOLLOW here).
func openNoFollow(p string, flag int) (*os.File, error) {
	st, err := os.Lstat(p)
	if err != nil {
		return nil, err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("symlink refused")
	}
	if flag == os.O_RDONLY {
		return safe.OpenShared(p) // the claude CLI must be able to replace its login file meanwhile
	}
	return os.OpenFile(p, flag, 0)
}

// canWriteCredentials: Windows reports every folder as writable (only the read-only attribute is checked), so
// the file decides.
func canWriteCredentials(file string) bool {
	st, err := os.Stat(file)
	return err == nil && st.Mode().Perm()&0o200 != 0
}

// inPlaceOK: does a failed rename-replace leave an in-place write as the way out? Windows refuses to replace a file
// another program has open with its own codes, which never equal syscall.EACCES and friends: access denied (5),
// not same device (17), sharing violation (32), lock violation (33); Node reports them as EPERM, EXDEV and EBUSY.
func inPlaceOK(err error) bool {
	var n syscall.Errno
	if !errors.As(err, &n) {
		return false
	}
	return n == 5 || n == 17 || n == 32 || n == 33
}
