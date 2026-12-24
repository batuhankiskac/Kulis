//go:build windows

package notifier

import (
	"os/exec"
	"syscall"
)

// hideWindow: no console window flashes for the toast.
func hideWindow(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }
