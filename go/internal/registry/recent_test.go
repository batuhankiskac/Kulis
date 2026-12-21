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

// dirAdapter lists *.jsonl below one root and counts its directory walks.
type dirAdapter struct {
	adapters.Adapter
	root  string
	walks int
}

func (d *dirAdapter) ID() string                          { return "dir" }
func (d *dirAdapter) Label() string                       { return "dir" }
func (d *dirAdapter) Detect(adapters.Env) adapters.Detect { return adapters.Detect{State: "ok"} }
func (d *dirAdapter) Parse(adapters.SourceRef, []adapters.Record, *adapters.ParseCtx) []event.Event {
	return nil
}
func (d *dirAdapter) Roots(adapters.Env) []string { return []string{d.root} }
func (d *dirAdapter) Discover(adapters.Env, adapters.DiscoverOpts) []adapters.SourceRef {
	d.walks++
	var out []adapters.SourceRef
	names, _ := filepath.Glob(filepath.Join(d.root, "*.jsonl"))
	for _, n := range names {
		out = append(out, adapters.SourceRef{Path: n})
	}
	return out
}

func TestScanRecentSkipsTheWalkUntilAFolderChanges(t *testing.T) {
	root := t.TempDir()
	f := filepath.Join(root, "a.jsonl")
	if err := os.WriteFile(f, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ad := &dirAdapter{root: root}
	r := New([]adapters.Adapter{ad}, Options{Tailer: tailer.New(tailer.Options{})})
	none := func([]event.Event) {}
	r.Scan(nil, none)
	walks := ad.walks
	if r.ScanRecent(none) || ad.walks != walks {
		t.Fatal("a quiet tick must not ask for a walk or do one")
	}
	h, _ := os.OpenFile(f, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = h.WriteString("{}\n{}\n")
	h.Close()
	if r.ScanRecent(none) || r.list[0].files[f].size != 9 {
		t.Fatalf("appended bytes not read by the quick tick (size %d)", r.list[0].files[f].size)
	}
	time.Sleep(20 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(root, "b.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !r.ScanRecent(none) {
		t.Fatal("a new file in a watched folder must ask for a full scan")
	}
	r.Scan(nil, none)
	if len(r.list[0].files) != 2 {
		t.Fatal("full scan missed the new file")
	}
}
