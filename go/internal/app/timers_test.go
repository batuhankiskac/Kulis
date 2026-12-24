package app

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestEveryTicksPastAPanicAndStops(t *testing.T) {
	a := &App{stopTimers: make(chan struct{})}
	var n atomic.Int32
	twice := make(chan struct{})
	a.every(5*time.Millisecond, func() {
		switch n.Add(1) {
		case 1:
			panic("consumer bug")
		case 2:
			close(twice)
		}
	})
	select {
	case <-twice:
	case <-time.After(5 * time.Second):
		t.Fatal("no tick after a panic")
	}
	close(a.stopTimers)
	a.timersDone.Wait()
	got := n.Load()
	time.Sleep(30 * time.Millisecond)
	if n.Load() != got {
		t.Fatal("ticked after the stop")
	}
}
