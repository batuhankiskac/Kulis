package registry

import (
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/tailer"

	_ "modernc.org/sqlite"
)

// dirAdapter lists *.jsonl below one root and counts its directory walks.
type dirAdapter struct {
	adapters.Adapter
	root  string
	walks int
}

func (d *dirAdapter) ID() string                         { return "dir" }
func (d *dirAdapter) Label() string                      { return "dir" }
func (d *dirAdapter) Detect(harness.Env) adapters.Detect { return adapters.Detect{State: "ok"} }
func (d *dirAdapter) Parse(adapters.SourceRef, []adapters.Record, *adapters.ParseCtx) []event.Event {
	return nil
}
func (d *dirAdapter) Roots(harness.Env) []string { return []string{d.root} }
func (d *dirAdapter) Discover(harness.Env, adapters.DiscoverOpts) []adapters.SourceRef {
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

type dbAdapter struct {
	dirAdapter
	path string
}

func (d *dbAdapter) SQLitePaths(harness.Env, float64) []string { return []string{d.path} }
func (d *dbAdapter) SQLiteRead(db *sql.DB, _ any, _ string) ([]event.Event, any, error) {
	return nil, nil, db.Ping()
}

// SQLite opens a FIFO in blocking mode: a pipe in place of a database would hang every later scan.
func TestScanSkipsAFifoDatabase(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.db")
	if exec.Command("mkfifo", p).Run() != nil {
		t.Skip("mkfifo unavailable")
	}
	ad := &dbAdapter{dirAdapter{root: t.TempDir()}, p}
	r := New([]adapters.Adapter{ad}, Options{Tailer: tailer.New(tailer.Options{}),
		OpenSQLite: func(p string) (*sql.DB, error) { return sql.Open("sqlite", "file:"+p+"?mode=ro") }})
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.Scan(nil, func([]event.Event) {})
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("scan hangs on a FIFO database")
	}
}
