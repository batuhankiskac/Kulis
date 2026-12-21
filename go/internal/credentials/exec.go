package credentials

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"time"
)

func dirOf(p string) string { return filepath.Dir(p) }

// cappedBuffer fails once more than max bytes arrive (execFile's maxBuffer).
type cappedBuffer struct {
	b   bytes.Buffer
	max int
}

var errMaxBuffer = errors.New("maxBuffer exceeded")

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if c.b.Len()+len(p) > c.max {
		return 0, errMaxBuffer
	}
	return c.b.Write(p)
}

// defaultExec runs name with a fixed argv (no shell) and returns stdout; stderr is discarded.
func defaultExec(name string, args []string, timeoutMs, maxBuffer int) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	out := &cappedBuffer{max: maxBuffer}
	cmd.Stdout = out
	if err := cmd.Run(); err != nil {
		return "", err
	}
	return out.b.String(), nil
}

// defaultSpawn runs name (no shell), writes stdin when given, discards stdout/stderr and reports exit code 0.
// Killed after securityWriteTimeout.
func defaultSpawn(name string, args []string, stdin []byte) bool {
	ctx, cancel := context.WithTimeout(context.Background(), securityWriteTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	return cmd.Run() == nil
}
