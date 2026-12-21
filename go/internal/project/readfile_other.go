//go:build !unix

package project

import "os"

// openFlags: no FIFOs at file paths and no O_NOFOLLOW on this platform; the guard's lstat refuses links.
const openFlags = os.O_RDONLY
