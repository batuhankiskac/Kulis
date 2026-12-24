package tailer

import (
	"os"
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
)

// The agent keeps its transcript open for writing all the time.
func TestTailWhileTheWriterHoldsTheFile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	w, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	tl := New(Options{})
	for i := 1; i <= 3; i++ {
		if _, err := w.WriteString("{\"n\":1}\n"); err != nil {
			t.Fatal(err)
		}
		n := 0
		res, err := tl.Read("t", p, func(recs []adapters.Record, _ bool) { n += len(recs) })
		if err != nil || n != 1 || res.Reset {
			t.Fatalf("read %d: %d records, %+v, %v", i, n, res, err)
		}
	}
}
