package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"
)

// TestMain runs the command itself when a test starts this binary again.
func TestMain(m *testing.M) {
	if port := os.Getenv("KULIS_TEST_SERVE"); port != "" {
		os.Args = []string{"kulis", "serve", "--demo", "--port", port}
		main()
		return
	}
	os.Exit(m.Run())
}

// R99-D4: the server outlives the reader of its output.
func TestServeSurvivesAClosedOutputPipe(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no SIGPIPE on Windows")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	defer w.Close()
	goDir, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0])
	cmd.Dir = goDir // web/ and pricing/ are next to it
	cmd.Env = append(os.Environ(), "KULIS_TEST_SERVE="+strconv.Itoa(port), "HOME="+t.TempDir())
	cmd.Stdout = w
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ended := make(chan error, 1)
	go func() { ended <- cmd.Wait() }()
	defer func() { _ = cmd.Process.Kill() }()
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		select {
		case err := <-ended:
			t.Fatalf("the server ended: %v", err)
		default:
		}
		// The first answer comes after the listening line was written.
		if res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/health", port)); err == nil {
			res.Body.Close()
			time.Sleep(300 * time.Millisecond)
			select {
			case err := <-ended:
				t.Fatalf("the server ended: %v", err)
			default:
			}
			return
		}
	}
	t.Fatal("the server did not answer")
}
