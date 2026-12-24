package sessionarchive

import (
	"fmt"
	"math/rand"
	"reflect"
	"testing"
	"time"
)

// The one-pass cap after an insert keeps exactly the records the full prune keeps.
func TestCapAfterInsertMatchesPrune(t *testing.T) {
	now := 1.75e12
	rnd := rand.New(rand.NewSource(3))
	for _, caps := range [][2]int{{40, 5}, {12, 5}, {4, 9}, {3, 3}} {
		a := New(Options{Now: func() float64 { return now }})
		a.capSessions, a.capDay = caps[0], caps[1]
		b := New(Options{Now: func() float64 { return now }})
		b.capSessions, b.capDay = caps[0], caps[1]
		for i := 0; i < 4000; i++ {
			in := Input{ID: fmt.Sprint("s", rnd.Intn(120)), StartedAt: now - float64(rnd.Intn(12))*D - float64(rnd.Intn(4))*60_000}
			a.Upsert(in)
			full := compactRecord(map[string]any{"h": hashID(in.ID), "ts": in.StartedAt})
			b.put(full)
			b.prune()
			if !reflect.DeepEqual(sortedKeysOf(a), sortedKeysOf(b)) {
				t.Fatalf("caps %v, step %d: kept %d, want %d", caps, i, len(a.m), len(b.m))
			}
		}
	}
}

func sortedKeysOf(a *Archive) map[string]float64 {
	out := map[string]float64{}
	for h, r := range a.m {
		out[h] = r.ts
	}
	return out
}

// With more sessions than the archive keeps, updating the ones it drops stays cheap (it sorted all records each
// time, under the app lock).
func TestUpdatesBeyondTheCapsAreCheap(t *testing.T) {
	now := 1.75e12
	a := New(Options{Now: func() float64 { return now }})
	put := func(d, i int) {
		a.Upsert(Input{ID: fmt.Sprint(d, "-", i), StartedAt: now - float64(d)*D + float64(i)})
	}
	for d := 1; d <= 60; d++ {
		for i := 0; i < 80; i++ {
			put(d, i+1000)
		}
	}
	const n = 300
	best := time.Hour // of several rounds: another process can only make a round slower
	for round := 0; round < 10; round++ {
		t0 := time.Now()
		for i := round * n; i < (round+1)*n; i++ {
			put(1+i%50, i%1000)
		}
		best = min(best, time.Since(t0)/n)
	}
	if best > 100*time.Microsecond {
		t.Fatalf("%v per dropped session", best)
	}
}
