package app

import (
	"fmt"
	"testing"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// R98-B2: before the app is ready nothing is sent, so a batch must not pay for the redacted views of its sessions (the
// last steps of a large start built every view several times under the app lock).
func TestNoSessionViewsBeforeReady(t *testing.T) {
	a := startHidden(t, `{}`)
	now := jsx.NowMs()
	var evs []event.Event
	for i := range 200 {
		evs = append(evs, event.Event{Key: fmt.Sprint("s", i), Harness: "claude", SessionID: fmt.Sprint("id", i), Ts: now - 60000, Type: "session", Title: "a title", Cwd: "/w/demo"})
	}
	a.ingestLocked(evs)
	a.mu.Lock()
	defer a.mu.Unlock()
	cost := func(ready bool) float64 {
		a.ready = ready
		return testing.AllocsPerRun(3, func() {
			for i := range 200 {
				a.dirty[fmt.Sprint("id", i)] = struct{}{}
			}
			a.flushDirty()
		})
	}
	before, after := cost(false), cost(true)
	if before > after/2 {
		t.Fatalf("%v allocations before ready, %v after", before, after)
	}
}
