package registry

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/tailer"
)

// countAdapter keeps a running total in the file state, like the codex adapter's cumulative counters.
type countAdapter struct {
	dirAdapter
	last int
}

func (c *countAdapter) Color() string      { return "" }
func (c *countAdapter) Confidence() string { return "" }

func (c *countAdapter) Discover(e harness.Env, o adapters.DiscoverOpts) []adapters.SourceRef {
	refs := c.dirAdapter.Discover(e, o)
	for i := range refs {
		refs[i].Kind = "jsonl"
	}
	return refs
}

func (c *countAdapter) Parse(ref adapters.SourceRef, recs []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	ctx.FileState.Unknown += len(recs)
	c.last = ctx.FileState.Unknown
	return []event.Event{{Key: ref.Path, SessionID: ref.Path, Type: "session", Ts: 1}}
}

// A rewritten file larger than one tailer sub-batch must be parsed with ONE fresh state, not a new one per sub-batch.
func TestResetKeepsStateAcrossSubBatches(t *testing.T) {
	f := filepath.Join(t.TempDir(), "a.jsonl")
	line := func(tag string) []byte { return []byte(fmt.Sprintf("{\"t\":%q}\n", tag)) }
	if err := os.WriteFile(f, bytes.Repeat(line("old"), 10), 0o600); err != nil {
		t.Fatal(err)
	}
	ad := &countAdapter{dirAdapter: dirAdapter{root: filepath.Dir(f)}}
	r := New([]adapters.Adapter{ad}, Options{Tailer: tailer.New(tailer.Options{BatchBytes: 64})})
	none := func([]event.Event) {}
	r.Scan(nil, none)
	if ad.last != 10 {
		t.Fatalf("first read: %d", ad.last)
	}
	if err := os.WriteFile(f, bytes.Repeat(line("new!"), 100), 0o600); err != nil {
		t.Fatal(err)
	}
	r.Scan(nil, none)
	if ad.last != 100 {
		t.Fatalf("state after the re-read counts %d records, want 100", ad.last)
	}
}

// Health, Progress and LiveHints are called by the HTTP handlers while a scan runs (meaningful with -race).
func TestHealthDuringScan(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 50; i++ {
		_ = os.WriteFile(filepath.Join(dir, fmt.Sprintf("%d.jsonl", i)), []byte("{}\nbad\n"), 0o600)
	}
	ad := &countAdapter{dirAdapter: dirAdapter{root: dir}}
	r := New([]adapters.Adapter{ad}, Options{Tailer: tailer.New(tailer.Options{})})
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				r.Health()
				r.Progress()
				r.LiveHints()
			}
		}
	}()
	for i := 0; i < 5; i++ {
		r.Scan(nil, func([]event.Event) {})
		_ = os.WriteFile(filepath.Join(dir, "x.jsonl"), bytes.Repeat([]byte("{}\n"), i+1), 0o600)
		r.ScanRecent(func([]event.Event) {})
	}
	close(stop)
	wg.Wait()
	if h := r.Health()[0]; h["sessions"] != 51 {
		t.Fatalf("sessions = %v", h["sessions"])
	}
}
