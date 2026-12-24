//go:build unix

package store

import (
	"errors"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

// killProbe is syscall.Kill(pid, 0); a variable so tests can fake EPERM/ESRCH.
var killProbe = func(pid int) error { return syscall.Kill(pid, 0) }

func pidExists(pid int) bool {
	err := killProbe(pid)
	if err == nil {
		return true
	}
	// EPERM => exists but owned by someone else => alive.
	return errors.Is(err, syscall.EPERM)
}

// isZombie (Linux): a zombie (exited, not yet reaped by its parent) still answers kill(0) but is not running.
func isZombie(pid int) bool {
	if runtime.GOOS != "linux" {
		return false
	}
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	st := string(b)
	// Field 3 (state) follows the last ')' of the command name, which may itself hold spaces or ')'.
	i := strings.LastIndexByte(st, ')')
	if i < 0 || i+3 > len(st) || st[i+2:i+3] != "Z" {
		return false
	}
	// A main thread that exited while others run also shows 'Z': the process is alive while it has other threads.
	ents, err := os.ReadDir("/proc/" + strconv.Itoa(pid) + "/task")
	if err != nil {
		return false
	}
	return len(ents) <= 1
}
