//go:build !windows

package setupstatus

import "syscall"

// executable is accessSync(f, X_OK): may the current user execute f.
func executable(name string) error { return syscall.Access(name, 0x1) }
