package history

import (
	"testing"
	"time"
)

// The app asks for the status with its own lock held: a slow disk must not hold it up.
func TestStatusDoesNotWaitForASave(t *testing.T) {
	h := New(t.TempDir(), func() float64 { return 1 })
	h.io.Lock() // as while a save runs
	defer h.io.Unlock()
	got := make(chan map[string]any, 1)
	go func() { got <- h.Status() }()
	select {
	case s := <-got:
		if s["state"] != "ok" {
			t.Errorf("status %v", s)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Status waits for the save")
	}
}
