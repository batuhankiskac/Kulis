package store

import (
	"fmt"
	"testing"
	"time"

	"kulis/internal/event"
)

// R97-A2: with the hint cap held (the initial scan), the matching pass must not run over the whole history again for
// every file. A pass per file took over 15 s here; the tree must still be complete when the hold ends.
func TestHeldSpawnCapStaysFast(t *testing.T) {
	const n, group = 4000, 200
	now := float64(time.Now().UnixMilli())
	st := New(Options{Now: func() float64 { return now }})
	st.HoldSpawnCap(true)
	base := now - 20*86_400_000
	t0 := time.Now()
	for i := 0; i < n; i++ {
		if i%group == 0 {
			var evs []event.Event
			for j := i; j < i+group; j++ {
				evs = append(evs, event.Event{Key: fmt.Sprint("t", j), Harness: "claude", SessionID: fmt.Sprint("p", i), Ts: base + float64(j)*200_000,
					Type: "spawn", Spawn: &event.Spawn{Harness: "codex"}})
			}
			st.Apply(evs)
		}
		st.Apply([]event.Event{{Key: fmt.Sprint("c", i), Harness: "codex", SessionID: fmt.Sprint("c", i), Ts: base + float64(i)*200_000 + 2000, Type: "session"}})
	}
	st.HoldSpawnCap(false)
	if d := time.Since(t0); d > 8*time.Second {
		t.Errorf("%d files took %v", n, d)
	}
	for i := 0; i < n; i++ {
		if s, want := st.Get(fmt.Sprint("c", i)), fmt.Sprint("p", i/group*group); s.ParentID != want {
			t.Fatalf("c%d has parent %q, want %q", i, s.ParentID, want)
		}
	}
}
