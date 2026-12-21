//go:build unix

package project

import "syscall"

// openFlags: O_NONBLOCK so a FIFO swapped in after the guard's lstat cannot block, O_NOFOLLOW for a leaf turned into
// a link (R80-01).
const openFlags = syscall.O_RDONLY | syscall.O_NONBLOCK | syscall.O_NOFOLLOW
