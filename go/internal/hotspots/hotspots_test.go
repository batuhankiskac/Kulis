package hotspots

// Ports of the original JS test hotspots (FilesOf is typed in Go, so the JS shape/NaN-edits cases map to typed rows).

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/insights"
)

var T0 = float64(time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC).UnixMilli())

const MIN = 60000.0

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

func files(r map[string]any) []map[string]any {
	var out []map[string]any
	for _, f := range r["files"].([]any) {
		out = append(out, f.(map[string]any))
	}
	return out
}

func find(r map[string]any, p string) map[string]any {
	for _, f := range files(r) {
		if f["path"] == p {
			return f
		}
	}
	return nil
}

func ip(n int) *int { return &n }

func TestAggregates(t *testing.T) {
	sessions := []Session{{"s1", "claude"}, {"s2", " codex "}, {"s3", ""}}
	data := map[string][]insights.FileEdit{
		"s1": {{Path: "/proj/a.js", Edits: 2, FirstTs: T0 + 10, LastTs: T0 + 30}, {Path: "/proj/b.js", Edits: 1, FirstTs: T0, LastTs: T0}},
		"s2": {{Path: "/proj/a.js", Edits: 3, FirstTs: T0, LastTs: T0 + 50}, {Path: "/proj/c.js", Edits: -1, FirstTs: math.NaN(), LastTs: math.Inf(1)}},
	}
	out := Build(Options{Sessions: sessions, FilesOf: func(sid string) []insights.FileEdit { return data[sid] }})
	if out["totalFiles"] != 3 || out["truncated"] != false {
		t.Fatal(js(out))
	}
	if got := js(find(out, "/proj/a.js")); got != `{"conflicts":0,"edits":5,"firstTs":`+js(T0)+`,"harnesses":["claude","codex"],"lastTs":`+js(T0+50)+`,"path":"/proj/a.js","sessions":2}` {
		t.Fatal(got)
	}
	if got := js(find(out, "/proj/c.js")); got != `{"conflicts":0,"edits":0,"firstTs":null,"harnesses":["codex"],"lastTs":null,"path":"/proj/c.js","sessions":1}` {
		t.Fatal(got)
	}
	var paths []string
	for _, f := range files(out) {
		paths = append(paths, f["path"].(string))
	}
	if strings.Join(paths, ",") != "/proj/a.js,/proj/b.js,/proj/c.js" {
		t.Fatal(paths)
	}
	skipped := Build(Options{Sessions: sessions, FilesOf: func(string) []insights.FileEdit {
		return []insights.FileEdit{{Path: ""}, {Edits: 5}, {Path: "/proj/z.js"}}
	}})
	if skipped["totalFiles"] != 1 {
		t.Fatal(js(skipped))
	}
}

func TestThrowingMissingDuplicates(t *testing.T) {
	var calls []string
	out := Build(Options{
		Sessions: []Session{{ID: "s1"}, {ID: "s1"}, {ID: "s2"}, {ID: ""}},
		FilesOf: func(sid string) []insights.FileEdit {
			calls = append(calls, sid)
			if sid == "s2" {
				panic("boom")
			}
			return []insights.FileEdit{{Path: "/proj/f.js", Edits: 2, LastTs: T0, FirstTs: math.NaN()}}
		},
	})
	if strings.Join(calls, ",") != "s1,s2" || out["totalFiles"] != 1 || files(out)[0]["sessions"] != 1 {
		t.Fatal(calls, js(out))
	}
	if js(Build(Options{Sessions: []Session{{ID: "s1"}}})) != `{"files":[],"totalFiles":0,"truncated":false}` || js(Build(Options{})) != `{"files":[],"totalFiles":0,"truncated":false}` {
		t.Fatal("empty")
	}
}

func TestConflictCounts(t *testing.T) {
	sessions := []Session{{"s1", "claude"}, {"s2", "claude"}}
	filesOf := func(string) []insights.FileEdit {
		return []insights.FileEdit{{Path: "/proj/a.js", Edits: 1, LastTs: T0}}
	}
	conflicts := []insights.Conflict{
		{A: "s1", B: "s2", Path: "/proj/a.js", LastTs: T0},
		{A: "s2", B: "s1", Path: "/proj/a.js", LastTs: T0 + 1},
		{A: "s1", B: "other", Path: "/proj/a.js", LastTs: T0 + 2},
		{A: "x", B: "y", Path: "/proj/a.js", LastTs: T0 + 3},
		{A: "s1", B: "s2", Path: "/proj/other.js", LastTs: T0},
		{A: "s1", B: "s2", Path: "", LastTs: T0},
	}
	snap := js(conflicts)
	out := Build(Options{Sessions: sessions, FilesOf: filesOf, Conflicts: conflicts})
	if files(out)[0]["conflicts"] != 3 || js(conflicts) != snap {
		t.Fatal(js(out))
	}
	none := Build(Options{Sessions: sessions, FilesOf: filesOf, Conflicts: []insights.Conflict{{A: "x", B: "y", Path: "/proj/a.js"}}})
	if files(none)[0]["conflicts"] != 0 {
		t.Fatal(js(none))
	}
}

func TestShortenAndClip(t *testing.T) {
	raw := "/proj/" + strings.Repeat("a", 50) + "/file.js"
	out := Build(Options{
		Sessions: []Session{{ID: "s1"}},
		FilesOf: func(string) []insights.FileEdit {
			return []insights.FileEdit{{Path: raw, Edits: 1, LastTs: T0}, {Path: "/proj/boom.js", Edits: 2, LastTs: T0}}
		},
		Shorten: func(p string) string {
			if p == "/proj/boom.js" {
				panic("nope")
			}
			return p[strings.LastIndex(p, "/")+1:]
		},
	})
	if find(out, "file.js") == nil || find(out, "/proj/boom.js") == nil {
		t.Fatal(js(out))
	}
	long := "/proj/" + strings.Repeat("b", 2100)
	clipped := Build(Options{Sessions: []Session{{ID: "s1"}}, FilesOf: func(string) []insights.FileEdit { return []insights.FileEdit{{Path: long, Edits: 1}} }})
	if len(files(clipped)[0]["path"].(string)) != 2000 {
		t.Fatal("clip")
	}
	fb := Build(Options{Sessions: []Session{{ID: "s1"}}, FilesOf: func(string) []insights.FileEdit { return []insights.FileEdit{{Path: raw, Edits: 1}} }, Shorten: func(string) string { return "" }})
	if files(fb)[0]["path"] != raw {
		t.Fatal(js(fb))
	}
}

func TestSortAndCap(t *testing.T) {
	sessions := []Session{{ID: "s1"}}
	nan := math.NaN()
	list := []insights.FileEdit{
		{Path: "/b.js", Edits: 2, LastTs: T0 + 5, FirstTs: nan},
		{Path: "/a.js", Edits: 2, LastTs: T0 + 5, FirstTs: nan},
		{Path: "/c.js", Edits: 2, LastTs: T0 + 9, FirstTs: nan},
		{Path: "/d.js", Edits: 2, LastTs: nan, FirstTs: nan},
		{Path: "/e.js", Edits: 5, LastTs: T0, FirstTs: nan},
	}
	out := Build(Options{Sessions: sessions, FilesOf: func(string) []insights.FileEdit { return list }, MaxFiles: ip(3)})
	var paths []string
	for _, f := range files(out) {
		paths = append(paths, f["path"].(string))
	}
	if out["totalFiles"] != 5 || out["truncated"] != true || strings.Join(paths, ",") != "/e.js,/c.js,/a.js" {
		t.Fatal(js(out))
	}
	full := Build(Options{Sessions: sessions, FilesOf: func(string) []insights.FileEdit { return list }})
	if p := files(full)[4]["path"]; p != "/d.js" {
		t.Fatal("null lastTs sorts last", p)
	}
	zero := Build(Options{Sessions: sessions, FilesOf: func(string) []insights.FileEdit { return list }, MaxFiles: ip(0)})
	if len(files(zero)) != 0 || zero["totalFiles"] != 5 || zero["truncated"] != true {
		t.Fatal(js(zero))
	}
	if list[0].Path != "/b.js" || list[4].Path != "/e.js" {
		t.Fatal("mutated")
	}
}

func TestRawConflicts(t *testing.T) {
	now := T0 + 2*MIN
	ins := insights.New(insights.Options{Now: func() float64 { return now }, Shorten: func(p string) string { return p[strings.LastIndex(p, "/")+1:] }})
	edit := func(sid string, ts float64, file string) {
		ins.Observe(&event.Event{Harness: "claude", SessionID: sid, Ts: ts, Type: "tool", Tool: &event.Tool{Name: "Edit", Files: []string{file}, Sig: "e"}}, nil)
	}
	edit("a", T0, "/proj/one.js")
	edit("b", T0+MIN, "/proj/one.js")
	edit("c", T0+30*1000, "/proj/two.js")
	edit("d", T0+2*MIN, "/proj/two.js")
	raw := ins.RawConflicts(math.NaN())
	if len(raw) != 2 || raw[0].A != "c" || raw[0].B != "d" || raw[0].Path != "/proj/two.js" || raw[1].Path != "/proj/one.js" || raw[0].LastTs != T0+2*MIN {
		t.Fatal(raw)
	}
	cs := ins.Conflicts(math.NaN())
	if cs[0].(map[string]any)["path"] != "two.js" || cs[1].(map[string]any)["path"] != "one.js" {
		t.Fatal(js(cs))
	}
	raw[0].Path = "mutated"
	if ins.RawConflicts(math.NaN())[0].Path != "/proj/two.js" {
		t.Fatal("not a copy")
	}
	if len(ins.RawConflicts(T0+insights.ConflictWindowMs+5*MIN)) != 0 {
		t.Fatal("window")
	}
	// End to end with insights as the source.
	h := Build(Options{Sessions: []Session{{"a", "claude"}, {"b", "claude"}}, FilesOf: func(sid string) []insights.FileEdit { return ins.Files(sid).Files }, Conflicts: ins.RawConflicts(math.NaN())})
	if f := files(h); len(f) != 1 || f[0]["conflicts"] != 1 || f[0]["sessions"] != 2 || f[0]["edits"] != 2.0 {
		t.Fatal(js(h))
	}
}
