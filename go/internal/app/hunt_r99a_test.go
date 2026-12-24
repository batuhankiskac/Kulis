package app

import (
	"fmt"
	"testing"

	"kulis/internal/calendar"
	"kulis/internal/event"
	"kulis/internal/jsx"
)

// With more sessions than the day feed remembered, every later look took old sessions for new ones and filled the
// day with starts that never happened.
func TestDayFeedWithManySessions(t *testing.T) {
	a := startHidden(t, `{}`)
	a.mu.Lock()
	defer a.mu.Unlock()
	now := jsx.NowMs()
	var evs []event.Event
	for i := 0; i < 8100; i++ {
		id := fmt.Sprint("old-", i)
		evs = append(evs, event.Event{Key: id, Harness: "claude", SessionID: id, Ts: now - 5*calendar.DayMs - float64(i)*1000, Type: "message", Role: "user"})
	}
	a.ingest(evs)
	for i := 0; i < 2; i++ {
		a.feed.Observe(a.store.List(), now)
	}
	a.ingest([]event.Event{{Key: "new", Harness: "claude", SessionID: "new", Ts: now, Type: "message", Role: "user"}})
	a.feed.Observe(a.store.List(), now)
	got := a.feed.Snapshot(now)["events"].([]any)
	if len(got) != 1 || got[0].(map[string]any)["sessionId"] != "new" {
		t.Fatalf("%d events, want only the start of the new session: %.300v", len(got), got)
	}
}

// Provider errors of old sessions, read after the recent ones, must not push those out of the short error window.
func TestOldErrorsKeepTheErrorWindow(t *testing.T) {
	a := startHidden(t, `{}`)
	a.mu.Lock()
	defer a.mu.Unlock()
	now := jsx.NowMs()
	for i := 0; i < 3; i++ {
		a.noteError(fmt.Sprint("new", i), "anthropic", now-float64(i)*1000)
	}
	for i := 0; i < 300; i++ {
		a.noteError(fmt.Sprint("old", i), "anthropic", now-calendar.DayMs-float64(i)*1000)
	}
	if n := a.errorCount("anthropic"); n != 3 {
		t.Fatalf("%v recent errors, want 3", n)
	}
}
