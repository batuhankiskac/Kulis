package main

import (
	"os"
	"testing"
	"time"
)

// R97-A6: the second signal must end the process while the first one still waits for the shutdown.
func TestSecondSignalQuitsAtOnce(t *testing.T) {
	sig, ready, code := make(chan os.Signal, 2), make(chan struct{}), make(chan int, 1)
	close(ready)
	hang := make(chan struct{})
	defer close(hang)
	go handleSignals(sig, ready, func() { <-hang }, func(c int) { code <- c })
	sig <- os.Interrupt
	select {
	case c := <-code:
		t.Fatalf("exit %d before the shutdown finished", c)
	case <-time.After(50 * time.Millisecond):
	}
	sig <- os.Interrupt
	select {
	case c := <-code:
		if c != 130 {
			t.Fatalf("exit code %d, want 130", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the second signal was ignored")
	}
}

func TestOneSignalClosesTheApp(t *testing.T) {
	sig, ready, code := make(chan os.Signal, 2), make(chan struct{}), make(chan int, 1)
	close(ready)
	closed := false
	go handleSignals(sig, ready, func() { closed = true }, func(c int) { code <- c })
	sig <- os.Interrupt
	if c := <-code; c != 0 || !closed {
		t.Fatalf("exit code %d, closed %v", c, closed)
	}
}
