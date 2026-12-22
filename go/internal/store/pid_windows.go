//go:build windows

package store

import "syscall"

const (
	processQueryLimitedInformation = 0x1000
	stillActive                    = 259
)

// killProbe is unused on Windows (kept so tests compile on every platform).
var killProbe = func(pid int) error { return nil }

// pidExists opens the process with the least access right and checks it has not exited. ACCESS_DENIED means the
// process exists but belongs to someone else (the EPERM case on unix).
func pidExists(pid int) bool {
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil {
		return err == syscall.ERROR_ACCESS_DENIED
	}
	defer syscall.CloseHandle(h)
	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err != nil {
		return true
	}
	return code == stillActive
}

func isZombie(pid int) bool { return false }
