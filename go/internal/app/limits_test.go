package app

import (
	"testing"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// A call is applied again when its model or price becomes known: one failed call must not look like an error spike.
func TestAFailedCallCountsOnce(t *testing.T) {
	a := startHidden(t, `{}`)
	a.mu.Lock()
	defer a.mu.Unlock()
	status := 529
	ev := event.Event{Key: "k", Harness: "claude", SessionID: "s", Ts: jsx.NowMs(), Type: "usage", Provider: "anthropic", Model: "m", Tokens: &event.Tokens{}, ErrorStatus: &status}
	for range 4 {
		a.applyUsageEvent(ev, nil)
	}
	if n := a.errorCount("anthropic"); n != 1 {
		t.Errorf("%v errors, want 1", n)
	}
	ev.Provider = "openai"
	a.applyUsageEvent(ev, nil)
	if x, y := a.errorCount("anthropic"), a.errorCount("openai"); x != 0 || y != 1 {
		t.Errorf("after the provider changed: %v and %v errors, want 0 and 1", x, y)
	}
	for i := range 300 {
		ev.Key = "k" + string(rune('A'+i))
		a.applyUsageEvent(ev, nil)
	}
	if n := a.errorCount("openai"); n != 200 {
		t.Errorf("%v errors kept, want 200", n)
	}
}
