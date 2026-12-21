package adaptertest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"

	"kulis/internal/adapters"
)

// Line is one JSONL line with its byte offset.
type Line struct {
	Line   string `json:"line"`
	Offset int64  `json:"offset"`
}

// Ref is the JSON form of a SourceRef (JS field names).
type Ref struct {
	AdapterID   string `json:"adapterId"`
	Path        string `json:"path,omitempty"`
	Kind        string `json:"kind,omitempty"`
	SessionHint string `json:"sessionHint,omitempty"`
	ParentHint  string `json:"parentHint,omitempty"`
	RunHint     string `json:"runHint,omitempty"`
	Home        string `json:"home,omitempty"`
}

// SourceRef converts to the Go type.
func (r Ref) SourceRef() adapters.SourceRef {
	return adapters.SourceRef{AdapterID: r.AdapterID, Path: r.Path, Kind: r.Kind, SessionHint: r.SessionHint, ParentHint: r.ParentHint, RunHint: r.RunHint, Home: r.Home}
}

// RefOf converts a SourceRef.
func RefOf(s adapters.SourceRef) Ref {
	return Ref{AdapterID: s.AdapterID, Path: s.Path, Kind: s.Kind, SessionHint: s.SessionHint, ParentHint: s.ParentHint, RunHint: s.RunHint, Home: s.Home}
}

// Ctx is the parse context of a case.
type Ctx struct {
	Now     float64 `json:"now"`
	MtimeMs float64 `json:"mtimeMs"`
}

// Batch is one parse() call.
type Batch struct {
	Ctx   Ctx    `json:"ctx"`
	Lines []Line `json:"lines"`
}

// Case is one file (one FileState) fed in batches.
type Case struct {
	Name    string  `json:"name,omitempty"`
	Adapter string  `json:"adapter"`
	Ref     Ref     `json:"ref"`
	Batches []Batch `json:"batches"`
}

// Result is what one case produced.
type Result struct {
	Events     []any `json:"events"`
	Unknown    int   `json:"unknown"`
	Recognized int   `json:"recognized"`
}

// RunGo runs a case through a Go adapter.
func RunGo(ad adapters.Adapter, c Case) Result {
	fs := &adapters.FileState{}
	var res Result
	for _, b := range c.Batches {
		var recs []adapters.Record
		for _, l := range b.Lines {
			if json.Valid([]byte(l.Line)) {
				recs = append(recs, adapters.Record{Raw: []byte(l.Line), Offset: l.Offset})
			}
		}
		evs := ad.Parse(c.Ref.SourceRef(), recs, &adapters.ParseCtx{Now: b.Ctx.Now, MtimeMs: b.Ctx.MtimeMs, FileState: fs})
		res.Events = append(res.Events, Views(evs)...)
	}
	res.Unknown, res.Recognized = fs.Unknown, fs.Recognized
	if res.Events == nil {
		res.Events = []any{}
	}
	return res
}

// ScriptPath is the absolute path of testdata/run.mjs.
func ScriptPath() string {
	_, f, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(f), "testdata", "run.mjs")
}

// RunNode runs the cases through the JS adapters (needs node on PATH).
func RunNode(cases []Case) ([]Result, error) {
	in, err := json.Marshal(map[string]any{"cases": cases})
	if err != nil {
		return nil, err
	}
	cmd := exec.Command("node", ScriptPath())
	cmd.Stdin = bytes.NewReader(in)
	var out, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("node: %v: %s", err, stderr.String())
	}
	var res []Result
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		return nil, err
	}
	return res, nil
}

// FileCase reads a JSONL file into a case with batches of n lines.
func FileCase(adapter string, ref adapters.SourceRef, n int, ctx Ctx) (Case, error) {
	b, err := os.ReadFile(ref.Path)
	if err != nil {
		return Case{}, err
	}
	c := Case{Name: ref.Path, Adapter: adapter, Ref: RefOf(ref)}
	var batch []Line
	off := int64(0)
	for _, l := range strings.SplitAfter(string(b), "\n") {
		line := strings.TrimRight(l, "\r\n")
		if strings.TrimSpace(line) != "" {
			batch = append(batch, Line{Line: line, Offset: off})
		}
		off += int64(len(l))
		if len(batch) >= n {
			c.Batches = append(c.Batches, Batch{Ctx: ctx, Lines: batch})
			batch = nil
		}
	}
	if len(batch) > 0 {
		c.Batches = append(c.Batches, Batch{Ctx: ctx, Lines: batch})
	}
	return c, nil
}

// clipFields are produced by safe.Clip (they differ while redact is a stub).
var clipFields = map[string]bool{"text": true, "title": true, "branch": true, "summary": true}

// mask drops fields that cannot match while a dependency is still a stub.
func mask(v any, stubClip, stubPerf bool) any {
	switch x := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, y := range x {
			if k == "cacheWrite1h" && y == float64(0) {
				continue // JS can emit cacheWrite1h: 0 (min(1h, cacheWrite) with cacheWrite 0); Go has no "present 0"
			}
			if f, ok := y.(float64); ok && k == "errorStatus" && (f > 9007199254740991 || f < -9007199254740991) {
				continue // Go keeps errorStatus as an int and drops integers beyond ±2^53
			}
			if stubClip && clipFields[k] {
				continue
			}
			if stubPerf && k == "errorText" {
				continue
			}
			out[k] = mask(y, stubClip, stubPerf)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, y := range x {
			out[i] = mask(y, stubClip, stubPerf)
		}
		return out
	}
	return v
}

// Diff compares two results; it returns "" when equal (stub-dependent fields ignored while stubs remain).
func Diff(want, got Result) string {
	sc, sp := RedactStub(), PerfStub()
	w := Canon(mask(Canon(want), sc, sp))
	g := Canon(mask(Canon(got), sc, sp))
	if reflect.DeepEqual(w, g) {
		return ""
	}
	wm, _ := w.(map[string]any)
	gm, _ := g.(map[string]any)
	var sb strings.Builder
	if !reflect.DeepEqual(wm["unknown"], gm["unknown"]) || !reflect.DeepEqual(wm["recognized"], gm["recognized"]) {
		fmt.Fprintf(&sb, "counters: want unknown=%v recognized=%v, got unknown=%v recognized=%v\n", wm["unknown"], wm["recognized"], gm["unknown"], gm["recognized"])
	}
	we, _ := wm["events"].([]any)
	ge, _ := gm["events"].([]any)
	if len(we) != len(ge) {
		fmt.Fprintf(&sb, "event count: want %d got %d\n", len(we), len(ge))
	}
	shown := 0
	for i := 0; i < len(we) || i < len(ge); i++ {
		var a, b any
		if i < len(we) {
			a = we[i]
		}
		if i < len(ge) {
			b = ge[i]
		}
		if !reflect.DeepEqual(a, b) {
			ja, _ := json.Marshal(a)
			jb, _ := json.Marshal(b)
			fmt.Fprintf(&sb, "event %d:\n  want %s\n  got  %s\n", i, ja, jb)
			if shown++; shown >= 3 {
				break
			}
		}
	}
	return sb.String()
}

// SortedKeys is a helper for stable test output.
func SortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
