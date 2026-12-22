//go:build unix

package project

import (
	"os"
	"syscall"
)

// openGit: O_NONBLOCK so a FIFO swapped in after the guard's lstat cannot block, O_NOFOLLOW for a leaf turned into
// a link (R80-01).
func openGit(p string) (*os.File, error) {
	return os.OpenFile(p, syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
}
