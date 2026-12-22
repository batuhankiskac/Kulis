package waste

import (
	"fmt"
	"testing"

	"kulis/internal/event"
)

// R98-A1: with the row list full, one more call must not copy the whole list (a first scan brings hundreds of thousands).
func TestObserveWithAFullListStaysCheap(t *testing.T) {
	w := New(Options{Now: func() float64 { return 1e12 }})
	n := 0
	add := func() {
		w.Observe(Obs{Key: fmt.Sprint("k", n), Sid: "s", Ts: 1e12 - 1e6 + float64(n), Harness: "claude", Model: "m", Tokens: &event.Tokens{In: 1}})
		n++
	}
	for n < 3*defaultMaxRows {
		add()
	}
	res := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			add()
		}
	})
	if got := res.AllocedBytesPerOp(); got > 20_000 {
		t.Errorf("%d bytes allocated per call", got)
	}
	if len(w.records) > defaultMaxRows+defaultMaxRows/4 {
		t.Errorf("list grew to %d rows", len(w.records))
	}
	w.trimRecords() // as Snapshot does; between trims the list may hold a quarter more
	if len(w.records) != defaultMaxRows || w.records[len(w.records)-1].ts != 1e12-1e6+float64(n-1) || cap(w.records) > 3*defaultMaxRows {
		t.Errorf("list: %d rows, room for %d", len(w.records), cap(w.records))
	}
}
