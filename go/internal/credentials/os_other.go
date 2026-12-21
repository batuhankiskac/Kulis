//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly)

package credentials

import (
	"errors"
	"os"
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
	return os.OpenFile(p, flag, 0)
}

// canWriteCredentials: Windows reports every folder as writable (only the read-only attribute is checked), so
// the file decides.
func canWriteCredentials(file string) bool {
	st, err := os.Stat(file)
	return err == nil && st.Mode().Perm()&0o200 != 0
}
