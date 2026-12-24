package tailer

import (
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kulis/internal/adapters"
)

type rec struct {
	raw string
	off int64
}

func readAll(t *testing.T, tl *Tailer, p string) ([]rec, Result) {
	t.Helper()
	var out []rec
	res, err := tl.Read("t", p, func(rs []adapters.Record, _ bool) {
		for _, r := range rs {
			out = append(out, rec{string(r.Raw), r.Offset})
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	return out, res
}

func appendFile(t *testing.T, p, s string) {
	t.Helper()
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString(s)
	f.Close()
}

func TestPartialLineThenOnce(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	appendFile(t, p, `{"a":1}`)
	tl := New(Options{})
	if r, _ := readAll(t, tl, p); len(r) != 0 {
		t.Fatalf("partial line emitted: %v", r)
	}
	appendFile(t, p, "\n")
	r, _ := readAll(t, tl, p)
	if len(r) != 1 || r[0].raw != `{"a":1}` {
		t.Fatalf("got %v", r)
	}
	if r, _ := readAll(t, tl, p); len(r) != 0 {
		t.Fatalf("re-emitted: %v", r)
	}
}

func TestOffsetsAndMultibyte(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	appendFile(t, p, "{\"t\":\"ğüş\"}\n{\"b\":2}\n")
	tl := New(Options{MaxChunk: 3})
	r, _ := readAll(t, tl, p)
	if len(r) != 2 || r[0].off != 0 || r[1].off != int64(len("{\"t\":\"ğüş\"}\n")) || r[0].raw != "{\"t\":\"ğüş\"}" {
		t.Fatalf("got %+v", r)
	}
}

func TestTruncationAndInodeReset(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "a.jsonl")
	appendFile(t, p, "{\"a\":1}\n{\"a\":2}\n")
	tl := New(Options{})
	readAll(t, tl, p)
	os.WriteFile(p, []byte("{\"a\":3}\n"), 0o644)
	r, res := readAll(t, tl, p)
	if !res.Reset || len(r) != 1 || r[0].raw != `{"a":3}` {
		t.Fatalf("truncate: %+v %+v", r, res)
	}
	// replace with a larger file (new inode)
	q := filepath.Join(dir, "b.jsonl")
	os.WriteFile(q, []byte("{\"x\":1}\n{\"x\":2}\n{\"x\":3}\n"), 0o644)
	os.Rename(q, p)
	r, res = readAll(t, tl, p)
	if !res.Reset || len(r) != 3 {
		t.Fatalf("inode: %+v %+v", r, res)
	}
}

func TestBadLinesAndMaxLine(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	appendFile(t, p, "{not json\n{\"ok\":1}\n"+`{"big":"`+strings.Repeat("x", 100)+"\"}\n{\"ok\":2}\n")
	tl := New(Options{MaxLine: 50})
	r, res := readAll(t, tl, p)
	if len(r) != 2 || res.BadLines != 2 {
		t.Fatalf("got %+v %+v", r, res)
	}
	// oversize unterminated line is skipped, its rest is not parsed later
	p2 := filepath.Join(t.TempDir(), "b.jsonl")
	appendFile(t, p2, `{"big":"`+strings.Repeat("y", 80))
	tl2 := New(Options{MaxLine: 50, MaxChunk: 16})
	readAll(t, tl2, p2)
	appendFile(t, p2, "\"}\n{\"ok\":3}\n")
	r, _ = readAll(t, tl2, p2)
	if len(r) != 1 || r[0].raw != `{"ok":3}` {
		t.Fatalf("got %+v", r)
	}
}

func TestMissingAndGuardAndForget(t *testing.T) {
	dir := t.TempDir()
	tl := New(Options{Guard: func(_, p string) error {
		if strings.HasSuffix(p, ".key") {
			return errors.New("denied")
		}
		return nil
	}})
	r, res := readAll(t, tl, filepath.Join(dir, "missing.jsonl"))
	if len(r) != 0 || res.Reset {
		t.Fatal("missing")
	}
	if _, err := tl.Read("t", filepath.Join(dir, "x.key"), nil); err == nil {
		t.Fatal("guard error swallowed")
	}
	p := filepath.Join(dir, "a.jsonl")
	appendFile(t, p, "{\"a\":1}\n")
	readAll(t, tl, p)
	tl.Forget(p)
	if r, _ := readAll(t, tl, p); len(r) != 1 {
		t.Fatal("forget did not re-read")
	}
}

func TestBlankBOMLines(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	appendFile(t, p, "\xEF\xBB\xBF\n   \n\t\n{\"a\":1}\r\n")
	r, res := readAll(t, New(Options{}), p)
	if len(r) != 1 || res.BadLines != 0 {
		t.Fatalf("%+v %+v", r, res)
	}
}

func TestArbitrarySplitsExactlyOnce(t *testing.T) {
	var all strings.Builder
	for i := 0; i < 200; i++ {
		fmt.Fprintf(&all, "{\"i\":%d,\"s\":\"%s\"}\n", i, strings.Repeat("é", i%7))
	}
	data := all.String()
	rnd := rand.New(rand.NewSource(1))
	p := filepath.Join(t.TempDir(), "a.jsonl")
	tl := New(Options{MaxChunk: 7})
	var got []string
	for pos := 0; pos < len(data); {
		n := 1 + rnd.Intn(60)
		if pos+n > len(data) {
			n = len(data) - pos
		}
		appendFile(t, p, data[pos:pos+n])
		pos += n
		r, _ := readAll(t, tl, p)
		for _, x := range r {
			got = append(got, x.raw)
		}
	}
	if len(got) != 200 {
		t.Fatalf("got %d records", len(got))
	}
	for i, g := range got {
		if !strings.HasPrefix(g, fmt.Sprintf("{\"i\":%d,", i)) {
			t.Fatalf("record %d out of order: %s", i, g)
		}
	}
}

func TestByteCapReportsMore(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	for i := 0; i < 100; i++ {
		appendFile(t, p, fmt.Sprintf("{\"i\":%d}\n", i))
	}
	tl := New(Options{MaxBytes: 64, MaxLine: 32, MaxChunk: 16})
	total := 0
	calls := 0
	for {
		r, res := readAll(t, tl, p)
		total += len(r)
		calls++
		if !res.More {
			break
		}
	}
	if total != 100 || calls < 2 {
		t.Fatalf("total %d calls %d", total, calls)
	}
}

// A read error in the middle of a file is reported (the registry then retries the file), never taken for its end.
func TestReadErrorIsNotEOF(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	appendFile(t, p, strings.Repeat("{\"a\":1}\n", 100))
	old := readAt
	defer func() { readAt = old }()
	readAt = func(f *os.File, b []byte, off int64) (int, error) {
		if off >= 128 {
			return 0, errors.New("input/output error")
		}
		return f.ReadAt(b, off)
	}
	tl := New(Options{MaxChunk: 128})
	if _, err := tl.Read("t", p, nil); err == nil {
		t.Fatal("the read error was swallowed: the rest of the file would never be read")
	}
}
