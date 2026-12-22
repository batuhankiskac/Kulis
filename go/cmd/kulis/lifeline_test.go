package main

import (
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// The server that Kulis.app starts must not outlive it, however the app ends: its stdin closes, the server quits.
func TestServeQuitsWhenTheLifelineCloses(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	goDir, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	cmd := exec.Command(os.Args[0])
	cmd.Dir = goDir // web/ and pricing/ are next to it
	cmd.Env = append(os.Environ(), "KULIS_TEST_SERVE="+strconv.Itoa(port), "HOME="+home, "USERPROFILE="+home, lifelineEnv+"=stdin")
	life, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	for i := 0; probeStatus(port) == nil; i++ {
		select {
		case err := <-done:
			t.Fatalf("the server ended while the lifeline was open: %v", err)
		case <-time.After(100 * time.Millisecond):
		}
		if i > 200 {
			t.Fatal("the server did not start")
		}
	}
	life.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("not a clean exit: %v", err)
		}
	case <-time.After(14 * time.Second):
		t.Fatal("the server outlived its lifeline")
	}
}

func TestLifelineAsksAgainWhenClosingHangs(t *testing.T) {
	r, w := io.Pipe()
	sig := make(chan os.Signal, 2)
	go followLifeline(r, sig, time.Millisecond)
	select {
	case <-sig:
		t.Fatal("quit while the lifeline was open")
	case <-time.After(50 * time.Millisecond):
	}
	w.Close()
	for i := 0; i < 2; i++ {
		select {
		case <-sig:
		case <-time.After(5 * time.Second):
			t.Fatalf("signal %d missing", i+1)
		}
	}
}
