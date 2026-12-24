//go:build !windows

package setupstatus

import "syscall"

// executable: may the current user execute the file (access X_OK).
func executable(name string) error { return syscall.Access(name, 0x1) }
