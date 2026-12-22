package registry

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/tailer"
)

// panicAdapter fails on one file.
type panicAdapter struct {
	countAdapter
	bad string
}

func (p *panicAdapter) Parse(ref adapters.SourceRef, recs []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	if filepath.Base(ref.Path) == p.bad {
		panic("boom")
	}
	return p.countAdapter.Parse(ref, recs, ctx)
}

// R97-A1: a parser failure happens inside the tailer's read; it must degrade the adapter and let the scan finish.
func TestParsePanicDuringTailerReadDoesNotHang(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"a.jsonl", "b.jsonl"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("{}\n{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	now := 1e12
	ad := &panicAdapter{countAdapter: countAdapter{dirAdapter: dirAdapter{root: dir}}, bad: "a.jsonl"}
	tl := tailer.New(tailer.Options{BatchBytes: 2}) // several sub-batches: the later ones follow the failure
	r := New([]adapters.Adapter{ad}, Options{Tailer: tl, Now: func() float64 { return now }})
	scan := func() {
		t.Helper()
		done := make(chan struct{})
		go func() { r.Scan(nil, func([]event.Event) {}); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("the scan hangs")
		}
	}
	scan()
	if h := r.Health()[0]; h["state"] != "degraded" {
		t.Fatalf("state = %v, want degraded", h["state"])
	}
	if s := tl.StateOf(filepath.Join(dir, "a.jsonl")); s != nil {
		t.Fatal("the failed file keeps its read position")
	}
	ad.bad = ""
	now += 60_000
	scan()
	if h := r.Health()[0]; h["state"] != "ok" || h["sessions"] != 2 {
		t.Fatalf("after the backoff: %v", h)
	}
}
