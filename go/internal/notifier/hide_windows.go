//go:build windows

package notifier

import (
	"os/exec"
	"syscall"
)

// hideWindow is execFile's windowsHide: no console window flashes for the toast.
func hideWindow(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }
