package sessionarchive

import (
	"fmt"
	"testing"
)

// R98-C1: one start with a clock that is years ahead must not age out the saved sessions.
func TestClockFarAheadKeepsLoadedSessions(t *testing.T) {
	const T = 1_750_000_000_000.0
	rows := []any{}
	for i := 0; i < 5; i++ {
		rows = append(rows, map[string]any{"h": fmt.Sprintf("%012x", i), "ts": T - float64(i)*day})
	}
	rows = append(rows, map[string]any{"h": "ffffffffffff", "ts": T - 500*day}) // really past the 400 days
	now := T + 6*365*day
	a := New(Options{Now: func() float64 { return now }})
	a.LoadState(rows)
	if !a.Upsert(Input{ID: "new", StartedAt: now, LastActivityAt: now}) {
		t.Fatal("not stored")
	}
	if a.Count() != 6 {
		t.Fatalf("%d records, want the 5 recent ones and the new one", a.Count())
	}
}
