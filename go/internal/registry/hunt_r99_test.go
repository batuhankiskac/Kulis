package registry

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/tailer"
)

// pairAdapter has two files per session, <id>.a.jsonl and <id>.b.jsonl, and lists the newest first.
type pairAdapter struct{ dirAdapter }

func (d *pairAdapter) Discover(harness.Env, adapters.DiscoverOpts) []adapters.SourceRef {
	names, _ := filepath.Glob(filepath.Join(d.root, "*.jsonl"))
	out := make([]adapters.SourceRef, len(names))
	for i, n := range names {
		id, _, _ := strings.Cut(filepath.Base(n), ".")
		out[len(names)-1-i] = adapters.SourceRef{Path: n, Kind: "jsonl", SessionHint: id}
	}
	return out
}

func (d *pairAdapter) Parse(ref adapters.SourceRef, recs []adapters.Record, _ *adapters.ParseCtx) []event.Event {
	return []event.Event{{SessionID: ref.SessionHint, Key: filepath.Base(ref.Path), Type: "session"}}
}

// R99-C3: the files of one session arrive as one batch, the newest first, in a full scan and in the quick tick.
func TestFilesOfOneSessionArriveTogether(t *testing.T) {
	root := t.TempDir()
	now := time.Now()
	write := func(name string, age time.Duration) {
		t.Helper()
		p := filepath.Join(root, name)
		f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString("{}\n")
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"s1.a.jsonl", "s2.a.jsonl", "s1.b.jsonl", "s2.b.jsonl"} {
		write(n, time.Minute)
	}
	r := New([]adapters.Adapter{&pairAdapter{dirAdapter{root: root}}}, Options{Tailer: tailer.New(tailer.Options{})})
	var got []string
	deliver := func(evs []event.Event) {
		var keys []string
		for _, e := range evs {
			keys = append(keys, strings.TrimSuffix(e.Key, ".jsonl"))
		}
		got = append(got, strings.Join(keys, "+"))
	}
	r.Scan(nil, deliver)
	if s := strings.Join(got, " "); s != "s2.b+s2.a s1.b+s1.a" {
		t.Errorf("full scan delivers %q", s)
	}
	got = nil
	write("s1.b.jsonl", 20*time.Second)
	write("s1.a.jsonl", 10*time.Second)
	if r.ScanRecent(deliver) {
		t.Fatal("nothing was added, so no full scan is due")
	}
	if s := strings.Join(got, " "); s != "s1.a+s1.b" {
		t.Errorf("quick tick delivers %q", s)
	}
}
