// Package history is Kulis' own persistent state, ~/.config/kulis/history.json: the only state Kulis keeps
//
// Content: {v:1, savedAt, stats, limits, net?, alerts?, budget?, prices?, limitSamples?, sessions?}. Numbers, names
// and timestamps only: never transcripts, prompts, paths or credentials. Writes go through safe.AssertKulisWritable,
// to a 0600 temp file in the same 0700 directory that is fsynced and renamed over the target. An existing file that
// cannot be used is moved aside to history.json.bad-<ms> before the first save, never overwritten. Load never fails
// (empty state on any problem); Save reports false. Never constructed in demo mode.
package history

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"sync"
	"syscall"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/safe"
)

const (
	fileName     = "history.json"
	maxBytes     = 32 * 1024 * 1024 // write cap: Save never writes more
	readMaxBytes = 96 * 1024 * 1024 // read cap (older files up to this are trimmed at load)
)

var dayLabel = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
var dayMaps = []string{"days", "models", "projects"}

// State is what Load returns.
type State struct {
	// Sections are the decoded sections by key: a map[string]any or []any each. The zero value is an empty history.
	Sections map[string]any
	// StatsRaw is the stats section as written in the file (property order kept, which stats.LoadArchive uses for
	// tie-breaks); nil when absent or when the section was trimmed at load (then use Sections).
	StatsRaw []byte
}

// Section is one part of the file. `stats` is a map[string]any, whose oldest days are dropped when the file is too large.
type Section struct {
	Key   string
	Value any
}

// History is one history file.
type History struct {
	home, file string
	now        func() float64

	io          sync.Mutex // one Load or Save at a time; guards what follows, up to mu
	lastWritten []byte
	trimFrom    string
	health

	mu    sync.Mutex // guards shown, so that Status does not wait for the disk
	shown health     // as the last Load or Save left it
}

// health is what Status reports.
type health struct {
	issue        string
	movedTo      *string
	saveDisabled bool
	saveFailed   string // "", "failed", "too large"
}

func (h *History) publish() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.shown = h.health
}

func Path(home string) string { return filepath.Join(safe.KulisStateDir(home), fileName) }

func New(home string, now func() float64) *History {
	return &History{home: home, file: Path(home), now: now}
}

func plainObj(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func dropBefore(stats map[string]any, cutoff string) map[string]any {
	if cutoff == "" || stats == nil {
		return stats
	}
	next := make(map[string]any, len(stats))
	for k, v := range stats {
		next[k] = v
	}
	for _, k := range dayMaps {
		m := plainObj(stats[k])
		if m == nil {
			continue
		}
		nm := make(map[string]any, len(m))
		for l, v := range m {
			if !(dayLabel.MatchString(l) && l < cutoff) {
				nm[l] = v
			}
		}
		next[k] = nm
	}
	return next
}

func trimCutoff(stats map[string]any, excess float64) string {
	if stats == nil {
		return ""
	}
	size := map[string]float64{}
	for _, k := range dayMaps {
		m := plainObj(stats[k])
		for l, v := range m {
			if dayLabel.MatchString(l) {
				b, _ := json.Marshal(v)
				size[l] += float64(len(b) + len(l) + 4)
			}
		}
	}
	labels := make([]string, 0, len(size))
	for l := range size {
		labels = append(labels, l)
	}
	sort.Strings(labels)
	if len(labels) < 2 {
		return ""
	}
	freed, i := 0.0, 0
	for i < len(labels)-1 && freed < excess {
		freed += size[labels[i]]
		i++
	}
	return labels[i]
}

func decode(b []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	return normNumbers(v), nil
}

// normNumbers turns json.Number into float64. A number beyond float64 is null, as JSON.stringify
// writes it: no reader uses an infinite value, and one would make the sections that go through encoding/json fail whole.
func normNumbers(v any) any {
	switch x := v.(type) {
	case json.Number:
		f, _ := x.Float64()
		if math.IsInf(f, 0) {
			return nil
		}
		return f
	case map[string]any:
		for k, e := range x {
			x[k] = normNumbers(e)
		}
	case []any:
		for i, e := range x {
			x[i] = normNumbers(e)
		}
	}
	return v
}

func isV1(j any) (map[string]any, bool) {
	m := plainObj(j)
	if m == nil {
		return nil, false
	}
	v, ok := m["v"].(float64)
	return m, ok && v == 1
}

const (
	loadTries = 5
	loadPause = 200 * time.Millisecond
)

// Load reads the file. Never fails: problems leave an empty state and are reported by Status. One that may pass (another
// program holds the file, on Windows) is tried again for a moment.
func (h *History) Load() State {
	h.io.Lock()
	defer h.io.Unlock()
	defer h.publish()
	for try := 1; ; try++ {
		s := h.load()
		if h.issue != "unreadable" || try == loadTries {
			return s
		}
		time.Sleep(loadPause)
	}
}

func (h *History) load() State {
	h.issue = ""
	st, err := os.Lstat(h.file)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			h.issue = "unreadable"
		}
		return State{}
	}
	if !safe.IsRegular(st) {
		h.issue = "not a plain file"
		return State{}
	}
	if st.Size() > readMaxBytes {
		h.issue = "file too large"
		return State{}
	}
	b, err := os.ReadFile(h.file)
	if err != nil {
		h.issue = "unreadable"
		return State{}
	}
	raw, err := decode(b)
	if err != nil {
		h.issue = "parse error"
		return State{}
	}
	j, ok := isV1(raw)
	if !ok {
		h.issue = "unknown version"
		return State{}
	}
	stats := plainObj(j["stats"])
	var statsRaw []byte
	trimmed := false
	if st.Size() > maxBytes && stats != nil {
		if cut := trimCutoff(stats, float64(st.Size())-maxBytes*0.9); cut != "" {
			stats = dropBefore(stats, cut)
			trimmed = true
		}
	}
	if stats != nil && !trimmed {
		var top map[string]json.RawMessage
		if json.Unmarshal(b, &top) == nil {
			statsRaw = top["stats"]
		}
	}
	out := State{Sections: map[string]any{}, StatsRaw: statsRaw}
	for k, v := range j {
		switch v.(type) {
		case map[string]any, []any:
			out.Sections[k] = v
		}
	}
	if trimmed {
		out.Sections["stats"] = stats
	}
	return out
}

func (h *History) missing() bool {
	_, err := os.Lstat(h.file)
	return errors.Is(err, fs.ErrNotExist)
}

func (h *History) stillUnusable() bool {
	st, err := os.Lstat(h.file)
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist)
	}
	if !safe.IsRegular(st) || st.Size() > readMaxBytes {
		return true
	}
	b, err := os.ReadFile(h.file)
	if err != nil {
		return true
	}
	raw, err := decode(b)
	if err != nil {
		return true
	}
	_, ok := isV1(raw)
	return !ok
}

// marshal panics on a value that cannot be encoded, so that Save fails and keeps the last file instead of writing an
// empty section over it.
func marshal(v any) []byte {
	b, err := jsx.Stringify(v)
	if err != nil {
		panic(err)
	}
	return b
}

// rename is os.Rename, tried again for a moment on Windows while another program (a virus scanner, a backup) has one of
// the files open: the last save before the exit has no later one to make up for it.
func rename(from, to string) error {
	for wait := 25 * time.Millisecond; ; wait *= 2 {
		err := os.Rename(from, to)
		var n syscall.Errno
		if err == nil || runtime.GOOS != "windows" || wait > 400*time.Millisecond || !errors.As(err, &n) || n != 5 && n != 32 && n != 33 {
			return err // 5 access denied, 32 sharing violation, 33 lock violation
		}
		time.Sleep(wait)
	}
}

// Save writes the sections, stats first and the others in the given order; false when nothing was written (unchanged, disabled or failed).
func (h *History) Save(sections ...Section) (ok bool) {
	h.io.Lock()
	defer h.io.Unlock()
	defer h.publish()
	if h.saveDisabled {
		return false
	}
	tmpPath := ""
	defer func() {
		if r := recover(); r != nil {
			ok = false
			h.saveFailed = "failed"
		}
		if !ok && tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()
	var stats map[string]any
	var rest []byte // the other sections, encoded
	for _, s := range sections {
		if s.Key == "stats" {
			stats = plainObj(s.Value)
			continue
		}
		b := marshal(s.Value)
		if string(b) == "null" && s.Key != "limits" { // limits is in every file since the first version
			continue
		}
		rest = append(append(append(append(rest, ','), marshal(s.Key)...), ':'), b...)
	}
	body := append(marshal(stats), rest...)
	if h.lastWritten != nil && bytes.Equal(body, h.lastWritten) {
		return false
	}
	fail := func() bool { h.saveFailed = "failed"; return false }
	dir := safe.KulisStateDir(h.home)
	if safe.AssertKulisWritable(h.file, h.home) != nil {
		return fail()
	}
	if os.MkdirAll(dir, 0o700) != nil {
		return fail()
	}
	if safe.AssertKulisWritable(h.file, h.home) != nil {
		return fail()
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".%s.%d.tmp", fileName, os.Getpid()))
	if safe.AssertKulisWritable(tmp, h.home) != nil {
		return fail()
	}
	pack := func() []byte {
		return slices.Concat([]byte(`{"v":1,"savedAt":`), marshal(h.now()), []byte(`,"stats":`), marshal(stats), rest, []byte("}"))
	}
	from := h.trimFrom
	stats = dropBefore(stats, from)
	out := pack()
	for tries := 0; len(out) > maxBytes; tries++ {
		cut := ""
		if tries < 4 {
			cut = trimCutoff(stats, float64(len(out))-maxBytes*0.9)
		}
		if cut == "" {
			h.saveFailed = "too large"
			return false
		}
		if from == "" || from <= cut {
			from = cut
		}
		stats = dropBefore(stats, from)
		out = pack()
	}
	// "unreadable" says nothing about the content: a file that can be read by now is the archive this run started without.
	if h.issue != "" && h.movedTo == nil && (h.issue != "unreadable" || h.missing()) && !h.stillUnusable() {
		e := ""
		h.movedTo = &e
	}
	if h.issue != "" && h.movedTo == nil {
		bad := filepath.Join(dir, fmt.Sprintf("%s.bad-%d", fileName, int64(h.now())))
		if safe.AssertKulisWritable(bad, h.home) != nil {
			return fail()
		}
		if err := rename(h.file, bad); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				e := ""
				h.movedTo = &e
			} else {
				h.saveDisabled = true
				return false
			}
		} else {
			b := filepath.Base(bad)
			h.movedTo = &b
		}
	}
	tmpPath = tmp
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return fail()
	}
	if _, err := f.Write(out); err != nil {
		f.Close()
		return fail()
	}
	// The data must be on disk before the rename publishes it.
	if err := f.Sync(); err != nil {
		f.Close()
		return fail()
	}
	f.Close()
	if err := rename(tmp, h.file); err != nil {
		return fail()
	}
	tmpPath = ""
	_ = os.Chmod(h.file, 0o600)
	h.lastWritten = body
	h.trimFrom = from
	h.saveFailed = ""
	return true
}

// Status is the health view: {state:'ok'|'unusable', reason?, movedTo?, savingDisabled?, savingFailed?}.
func (h *History) Status() map[string]any {
	h.mu.Lock()
	s := h.shown
	h.mu.Unlock()
	if s.saveFailed == "too large" {
		return map[string]any{"state": "unusable", "reason": "history too large to save (last saved file kept)", "savingFailed": true}
	}
	if s.issue == "" {
		if s.saveFailed != "" {
			return map[string]any{"state": "unusable", "reason": "save failed (read-only or full)", "savingFailed": true}
		}
		return map[string]any{"state": "ok"}
	}
	m := map[string]any{"state": "unusable", "reason": s.issue}
	if s.movedTo != nil && *s.movedTo != "" {
		m["movedTo"] = *s.movedTo
	}
	if s.saveDisabled {
		m["savingDisabled"] = true
	}
	return m
}
