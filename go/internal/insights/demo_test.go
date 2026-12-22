package insights

// Port of the insights part of the original JS test demo-features: the demo scene produces one conflict pair and one stuck
// session.

import (
	"sync"
	"testing"
	"time"

	"kulis/internal/demo"
	"kulis/internal/event"
)

func TestDemoConflictAndStuck(t *testing.T) {
	T := float64(time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC).UnixMilli())
	var mu sync.Mutex
	var live []event.Event
	d := demo.New(demo.Options{Seed: 42, Now: func() float64 { return T }, Location: time.UTC, Emit: func(evs []event.Event) {
		mu.Lock()
		live = append(live, evs...)
		mu.Unlock()
	}})
	var alerts []string
	ins := New(Options{Now: func() float64 { return T }, Alert: func(k, _, _ string) bool { alerts = append(alerts, k); return true }})
	sids := map[string]bool{}
	feed := func(e event.Event) {
		ins.Observe(&e, nil)
		if e.SessionID != "" {
			sids[e.SessionID] = true
		}
	}
	drain := func() {
		mu.Lock()
		evs := live
		live = nil
		mu.Unlock()
		for _, e := range evs {
			feed(e)
		}
	}
	for _, e := range d.History() {
		feed(e)
	}
	d.Start()
	d.Stop()
	drain()
	conflictSeen, stuckSeen := false, false
	check := func() {
		if len(ins.Conflicts(T)) > 0 {
			conflictSeen = true
		}
		for s := range sids {
			if ins.Stuck(s, NaN) != nil {
				stuckSeen = true
			}
		}
	}
	check()
	for i := 0; i < 1500 && !(conflictSeen && stuckSeen); i++ {
		T += 1200
		d.Step()
		drain()
		check()
	}
	if !conflictSeen || !stuckSeen {
		t.Fatal("conflict", conflictSeen, "stuck", stuckSeen)
	}
	if d.LiveCount() > demo.LiveCap {
		t.Fatal(d.LiveCount())
	}
}
