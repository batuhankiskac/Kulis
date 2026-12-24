// Package tailer is the SOLE reader of transcript (jsonl) content.
//
// Maintainer notes:
//   - Read-only: opens files with safe.OpenShared (a FIFO swapped in never blocks, an agent can still rename the file). Never writes or locks.
//   - Every read first calls the injected guard(adapterID, path); a guard error is returned to the caller, never swallowed.
//   - Incremental: per file {ino, size, offset, carry, badLines, tail}. A read fetches bytes [offset, EOF) in chunks.
//   - offset counts the bytes consumed INCLUDING the bytes held in carry (the trailing partial line); carry is kept
//     as bytes so a multibyte character split across reads is never corrupted.
//   - A partial last line is emitted only after its newline arrives (exactly once).
//   - Truncation (size < offset), an inode change, or a changed tail fingerprint (the last bytes consumed no longer
//     match the file at that position) => offset 0, carry dropped, Result.Reset = true.
//   - Lines longer than MaxLine are skipped (never buffered beyond MaxLine) and counted in BadLines; so are lines
//     that are not valid JSON. Whitespace-only lines are ignored; a UTF-8 BOM at offset 0 is stripped.
//   - Record.Offset = byte offset of the START of the line.
//   - At most ~MaxBytes are consumed per call (Result.More = true when the cap stopped it); the caller delivers the
//     batch and calls again. Unlike the JS, records are handed out in sub-batches through the onBatch callback
//     (at most BatchBytes of raw lines each), so a 32 MiB read never holds 32 MiB of parsed records at once.
//   - A missing file returns an empty result (Reset when we had state for it).
package tailer

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"sync"
	"syscall"

	"kulis/internal/adapters"
	"kulis/internal/jv"
	"kulis/internal/safe"
)

const tailLen = 32

// Options configure a Tailer.
type Options struct {
	MaxChunk   int                                // read size (default 1 MiB)
	MaxLine    int                                // longest accepted line (default 8 MiB)
	MaxBytes   int64                              // bytes consumed per Read call (default 32 MiB)
	BatchBytes int                                // raw line bytes per onBatch call (default 4 MiB)
	Guard      func(adapterID, path string) error // may this adapter read this file
}

// Result of one Read.
type Result struct {
	BadLines int
	Reset    bool
	More     bool
}

type state struct {
	ino      uint64
	size     int64
	offset   int64
	carry    []byte
	badLines int
	skipping bool
	tail     []byte
}

// Tailer reads JSONL files incrementally.
type Tailer struct {
	o      Options
	mu     sync.Mutex
	states map[string]*state
	buf    []byte

	// Scratch reused across reads (dropped after an unusually large read so a single huge line is not kept).
	batch     []adapters.Record
	batchData []byte
	join      []byte
}

// New creates a Tailer.
func New(o Options) *Tailer {
	if o.MaxChunk <= 0 {
		o.MaxChunk = 1 << 20
	}
	if o.MaxLine <= 0 {
		o.MaxLine = 8 << 20
	}
	if o.MaxBytes <= 0 {
		o.MaxBytes = 32 << 20
	}
	if o.BatchBytes <= 0 {
		o.BatchBytes = 4 << 20
	}
	return &Tailer{o: o, states: map[string]*state{}}
}

// readAt is os.File.ReadAt (replaced in tests to inject read errors).
var readAt = (*os.File).ReadAt

func isMissing(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) || errors.Is(err, syscall.EISDIR)
}

func sameTail(f *os.File, s *state) bool {
	n := len(s.tail)
	if n == 0 || s.offset < int64(n) {
		return true
	}
	b := make([]byte, n)
	got, _ := f.ReadAt(b, s.offset-int64(n))
	return got == n && bytes.Equal(b, s.tail)
}

// Read reads the new complete lines of path for an adapter and hands them to onBatch in order (possibly several calls).
// onBatch must not retain the records' Raw slices.
// reset is true for the first batch only, when the file was reset (re-read from 0) before these records: a caller that
// starts a fresh parser state on it must not do so again for the later batches of the same read.
func (t *Tailer) Read(adapterID, path string, onBatch func(recs []adapters.Record, reset bool)) (Result, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.read(adapterID, path, onBatch, false)
}

func (t *Tailer) read(adapterID, path string, onBatch func([]adapters.Record, bool), again bool) (Result, error) {
	if t.o.Guard != nil {
		if err := t.o.Guard(adapterID, path); err != nil {
			return Result{}, err
		}
	}
	f, err := safe.OpenShared(path)
	if err != nil {
		if isMissing(err) {
			_, had := t.states[path]
			delete(t.states, path)
			return Result{Reset: had}, nil
		}
		return Result{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return Result{}, err
	}
	if !safe.IsRegular(st) {
		return Result{}, nil
	}
	ino := inodeOf(st)
	s := t.states[path]
	reset := false
	if s == nil {
		s = &state{ino: ino}
		t.states[path] = s
	} else if ino != s.ino || st.Size() < s.offset || !sameTail(f, s) {
		s.ino = ino
		s.offset = 0
		s.carry = nil
		s.skipping = false
		s.tail = nil
		reset = true
	}
	s.size = st.Size()

	end := st.Size()
	pos := s.offset
	pending := s.carry
	tail := append([]byte(nil), s.tail...)
	bad := 0
	if cap(t.buf) < t.o.MaxChunk {
		t.buf = make([]byte, t.o.MaxChunk)
	}
	buf := t.buf[:t.o.MaxChunk]

	// Records of the current sub-batch. Raw slices point into batchData (copied lines), flushed at BatchBytes.
	// Both buffers are reused across reads: onBatch consumes records synchronously and must not keep them.
	batch := t.batch[:0]
	batchData := t.batchData[:0]
	defer func() {
		t.batch, t.batchData = batch[:0], batchData[:0]
		if cap(t.batchData) > 2*t.o.BatchBytes {
			t.batch, t.batchData = nil, nil
		}
		if cap(t.join) > 2*t.o.MaxChunk {
			t.join = nil
		}
	}()
	fresh := reset || again
	flush := func() {
		if len(batch) == 0 {
			return
		}
		if onBatch != nil {
			onBatch(batch, fresh)
		}
		fresh = false
		batch = batch[:0]
		batchData = batchData[:0]
	}
	// Deferred delivery: the tail re-check below may still reject this read, so lines are delivered only after it.
	// To keep memory bounded we deliver eagerly and, on a rejected read, report Reset (the store replaces by key, so
	// replayed records are harmless) — the same outcome the JS reaches by re-reading.
	handleLine := func(data []byte, off int64) {
		e := len(data)
		if e > 0 && data[e-1] == '\r' {
			e--
		}
		line := data[:e]
		if len(line) == 0 {
			return
		}
		if len(line) > t.o.MaxLine {
			bad++
			return
		}
		if off == 0 && bytes.HasPrefix(line, []byte{0xEF, 0xBB, 0xBF}) {
			line = line[3:]
		}
		if len(bytes.TrimSpace(line)) == 0 {
			return
		}
		if !jv.Valid(line) {
			bad++
			return
		}
		start := len(batchData)
		batchData = append(batchData, line...)
		batch = append(batch, adapters.Record{Raw: batchData[start:len(batchData):len(batchData)], Offset: off})
		if len(batchData) >= t.o.BatchBytes {
			flush()
		}
	}

	limit := t.o.MaxBytes
	if int64(t.o.MaxLine+1) > limit {
		limit = int64(t.o.MaxLine + 1)
	}
	stop := pos + limit
	capped := false
	for pos < end {
		if pos >= stop {
			capped = true
			break
		}
		want := int64(len(buf))
		if end-pos < want {
			want = end - pos
		}
		n, rerr := readAt(f, buf[:want], pos)
		if n == 0 {
			if rerr != nil && rerr != io.EOF {
				// Not the end of the file (I/O error, a locked range on Windows): the caller forgets the file and retries.
				return Result{}, rerr
			}
			break // file shrank under us; the next read detects truncation
		}
		pos += int64(n)
		chunk := buf[:n]
		var data []byte
		if len(pending) > 0 {
			t.join = append(append(t.join[:0], pending...), chunk...)
			data = t.join
		} else {
			data = chunk
		}
		if len(chunk) >= tailLen {
			tail = append(tail[:0], chunk[len(chunk)-tailLen:]...)
		} else {
			tail = append(tail, chunk...)
			if len(tail) > tailLen {
				tail = append(tail[:0], tail[len(tail)-tailLen:]...)
			}
		}
		base := pos - int64(len(data))
		startIdx := 0
		if s.skipping {
			nl := bytes.IndexByte(data, '\n')
			if nl == -1 {
				pending = nil
				continue
			}
			startIdx = nl + 1
			s.skipping = false
		}
		for {
			nl := bytes.IndexByte(data[startIdx:], '\n')
			if nl == -1 {
				break
			}
			handleLine(data[startIdx:startIdx+nl], base+int64(startIdx))
			startIdx += nl + 1
		}
		rest := len(data) - startIdx
		if rest > t.o.MaxLine {
			s.skipping = true
			bad++
			pending = nil
		} else if rest > 0 {
			pending = append([]byte(nil), data[startIdx:]...)
		} else {
			pending = nil
		}
	}
	flush()
	if pos > s.offset {
		n := len(tail)
		b := make([]byte, n)
		got := 0
		if n > 0 {
			got, _ = f.ReadAt(b, pos-int64(n))
		}
		if got != n || !bytes.Equal(b, tail) || !sameTail(f, s) {
			delete(t.states, path)
			if again {
				return Result{Reset: true}, nil
			}
			r, err := t.read(adapterID, path, onBatch, true)
			r.Reset = true
			return r, err
		}
	}
	s.offset = pos
	s.carry = pending
	s.tail = tail
	s.badLines += bad
	return Result{BadLines: bad, Reset: reset, More: capped}, nil
}

// Forget drops the state of path.
func (t *Tailer) Forget(path string) {
	t.mu.Lock()
	delete(t.states, path)
	t.mu.Unlock()
}

// State is a copy of a file's state (tests).
type State struct {
	Ino      uint64
	Size     int64
	Offset   int64
	Carry    string
	BadLines int
}

// StateOf returns the state of path, or nil.
func (t *Tailer) StateOf(path string) *State {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := t.states[path]
	if s == nil {
		return nil
	}
	return &State{Ino: s.ino, Size: s.size, Offset: s.offset, Carry: string(s.carry), BadLines: s.badLines}
}
