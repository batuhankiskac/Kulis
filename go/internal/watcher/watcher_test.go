package watcher

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestTicksAndStops(t *testing.T) {
	var n atomic.Int32
	w := New(Options{Interval: 10 * time.Millisecond, OnHint: func() {
		if n.Add(1) == 1 {
			panic("consumer bug")
		}
	}})
	w.Start()
	w.Start()
	time.Sleep(60 * time.Millisecond)
	w.Stop()
	w.Stop()
	got := n.Load()
	if got < 2 {
		t.Fatalf("ticks after panic: %d", got)
	}
	time.Sleep(30 * time.Millisecond)
	if n.Load() != got {
		t.Fatal("ticked after Stop")
	}
	New(Options{}).Stop() // stop before start must not block
}
