//go:build !windows

package notifier

import "os/exec"

func hideWindow(*exec.Cmd) {}
