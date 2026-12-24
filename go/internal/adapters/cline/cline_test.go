package cline

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/kit"
)

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

func uiFixture(now float64) []any {
	return []any{
		map[string]any{"ts": now - 50000, "type": "say", "say": "text", "text": "Implement the widget"},
		map[string]any{"ts": now - 49000, "type": "say", "say": "api_req_started", "text": js(map[string]any{"tokensIn": 100, "tokensOut": 30, "cacheWrites": 5, "cacheReads": 60, "cost": 0.02})},
		map[string]any{"ts": now - 48000, "type": "ask", "ask": "tool", "text": js(map[string]any{"tool": "editedExistingFile", "path": "src/a.js"})},
		map[string]any{"ts": now - 47000, "type": "ask", "ask": "command", "text": "npm test"},
		map[string]any{"ts": now - 46000, "type": "say", "say": "completion_result", "text": "done"},
	}
}

// adapters-more: ui_messages api_req_started tokens, tools, completion, task_metadata model (Cline side; the Roo
// side is in package roo).
func TestTaskFiles(t *testing.T) {
	home := t.TempDir()
	now := jsx.NowMs()
	gs := filepath.Join(home, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks", "1712345678901")
	adaptertest.WriteFixture(t, filepath.Join(gs, "ui_messages.json"), uiFixture(now))
	adaptertest.WriteFixture(t, filepath.Join(gs, "task_metadata.json"), map[string]any{"model_usage": []any{
		map[string]any{"ts": now - 49500, "model_id": "claude-old", "model_provider_id": "anthropic", "mode": "act"},
		map[string]any{"ts": now - 49400, "model_id": "claude-new", "model_provider_id": "anthropic"},
	}})
	evs := adaptertest.NewHomeScanner(New(), home).Scan()
	u := adaptertest.LastUsage(evs)
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 100, Out: 30, CacheRead: 60, CacheWrite: 5}) || u[0].ReportedCost == nil || *u[0].ReportedCost != 0.02 {
		t.Fatalf("usage %+v", u)
	}
	var edit, cmd, end bool
	model, title := "", ""
	for _, e := range evs {
		edit = edit || (e.Type == "tool" && e.Tool.Name == "editedExistingFile" && e.Tool.Summary == "src/a.js")
		cmd = cmd || (e.Type == "tool" && e.Tool.Name == "command")
		end = end || e.Type == "end"
		if e.Type == "model" && model == "" {
			model = e.Model
		}
		if e.Type == "session" && title == "" {
			title = e.Title
		}
	}
	if !edit || !cmd || !end || model != "claude-new" || title != "Implement the widget" {
		t.Fatalf("edit %v cmd %v end %v model %q title %q", edit, cmd, end, model, title)
	}
}

func parse(ref adapters.SourceRef, recs []adapters.Record) []event.Event {
	return New().Parse(ref, recs, &adapters.ParseCtx{Now: 1.7e12, MtimeMs: 1.7e12, FileState: &adapters.FileState{}})
}

// D1: messages.json same-name tool calls without an id keep distinct, stable keys.
func TestSameNameToolsDistinctStableKeys(t *testing.T) {
	ref := adapters.SourceRef{Path: "/x/t1/t1.messages.json", Kind: "json", SessionHint: "t1"}
	twoBash := []any{map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{"command": "ls"}}, map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{"command": "pwd"}}}
	keys := func() []string {
		var out []string
		for _, e := range parse(ref, adaptertest.Objs(map[string]any{"messages": []any{map[string]any{"role": "assistant", "id": "a", "content": twoBash}}})) {
			if e.Type == "tool" {
				out = append(out, e.Key)
			}
		}
		return out
	}
	a, b := keys(), keys()
	if len(a) != 2 || a[0] == a[1] || a[0] != b[0] || a[1] != b[1] {
		t.Fatalf("%v %v", a, b)
	}
}

// D5: ui_messages with missing or repeated ts keep distinct, stable keys.
func TestMissingOrRepeatedTsKeys(t *testing.T) {
	const T = 1.7e12
	ref := adapters.SourceRef{Path: "/x/t1/ui_messages.json", Kind: "json", SessionHint: "t1"}
	recs := adaptertest.Objs([]any{
		map[string]any{"type": "say", "say": "text", "text": "task"},
		map[string]any{"type": "ask", "ask": "tool", "text": js(map[string]any{"tool": "readFile", "path": "a"})},
		map[string]any{"type": "ask", "ask": "tool", "text": js(map[string]any{"tool": "readFile", "path": "b"})},
		map[string]any{"ts": T, "type": "ask", "ask": "command", "text": "ls"},
		map[string]any{"ts": T, "type": "ask", "ask": "command", "text": "pwd"},
		map[string]any{"ts": T + 1, "type": "say", "say": "api_req_started", "text": js(map[string]any{"tokensIn": 1})},
		map[string]any{"ts": T + 1, "type": "say", "say": "api_req_started", "text": js(map[string]any{"tokensIn": 2})},
	})
	keys := func() []string {
		var out []string
		for _, e := range parse(ref, recs) {
			if e.Type != "session" {
				out = append(out, e.Key)
			}
		}
		return out
	}
	a, b := keys(), keys()
	set := map[string]bool{}
	for i, k := range a {
		set[k] = true
		if b[i] != k {
			t.Fatalf("unstable %v %v", a, b)
		}
	}
	if len(a) != 6 || len(set) != 6 {
		t.Fatalf("%v", a)
	}
}

// R92-02: a ts-less record keeps its first-seen time when the file is rewritten.
func TestFirstSeenTimeAcrossRewrites(t *testing.T) {
	ref := adapters.SourceRef{SessionHint: "abc12345", Path: "/x/abc12345/abc12345.messages.json", Kind: "json"}
	rec := adaptertest.Objs(map[string]any{"messages": []any{map[string]any{"role": "assistant", "id": "m1", "metrics": map[string]any{"inputTokens": 5, "outputTokens": 5}}}})
	fs := &adapters.FileState{}
	usage := func(mtime float64) event.Event {
		for _, e := range ParseTask(ID, ref, rec, &adapters.ParseCtx{MtimeMs: mtime, FileState: fs}) {
			if e.Type == "usage" {
				return e
			}
		}
		t.Fatal("no usage")
		return event.Event{}
	}
	a := usage(1.7e12)
	b := usage(1.7e12 + 5*86400000)
	if a.Key != b.Key || b.Ts != 1.7e12 {
		t.Fatalf("%+v %+v", a, b)
	}
}

func TestPlatformRootsAndMissingHome(t *testing.T) {
	home := filepath.Join(t.TempDir(), "nope")
	a := New()
	env := harness.Env{Home: home, Platform: "linux"}
	if a.Detect(env).State != "absent" || len(a.Discover(env, adapters.DiscoverOpts{})) != 0 {
		t.Fatal("missing home")
	}
	mac := a.Roots(harness.Env{Home: home, Platform: "darwin"})
	want := filepath.Join(home, "Library", "Application Support", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks")
	if len(mac) == 0 || mac[0] != want {
		t.Fatalf("darwin roots %v", mac)
	}
}

func TestBasename(t *testing.T) {
	for in, want := range map[string]string{"": "", "/": "", "/a/b.json": "b.json", "/a/b/": "b", "c": "c"} {
		if got := kit.Basename(in); got != want {
			t.Errorf("Basename(%q) = %q, want %q", in, got, want)
		}
	}
}
