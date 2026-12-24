package amp

import (
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

// adapters-more: thread json yields usage, tools, title and workspace cwd; keys are unique within one parse.
func TestThread(t *testing.T) {
	home := t.TempDir()
	now := jsx.NowMs()
	tid := "T-0000aaaa-1111-2222-3333-444455556666"
	thread := map[string]any{
		"v": 1, "id": tid, "created": now - 60000, "title": "Amp thread",
		"env": map[string]any{"initial": map[string]any{"trees": []any{map[string]any{"displayName": "demo", "uri": "file:///home/demo/a"}}}},
		"messages": []any{
			map[string]any{"role": "user", "messageId": 0, "content": []any{map[string]any{"type": "text", "text": "go"}}, "meta": map[string]any{"sentAt": now - 59000}},
			map[string]any{"role": "assistant", "messageId": 1, "content": []any{map[string]any{"type": "tool_use", "id": "tu", "name": "Bash", "input": map[string]any{"cmd": "ls"}}},
				"state": map[string]any{"type": "complete", "stopReason": "end_turn"},
				"usage": map[string]any{"model": "claude-z", "inputTokens": 10, "outputTokens": 4, "cacheCreationInputTokens": 2, "cacheReadInputTokens": 6, "timestamp": adaptertest.ISO(now - 59000)}},
		},
	}
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "amp", "threads", tid+".json"), thread)
	evs := adaptertest.NewHomeScanner(New(), home).Scan()
	u := adaptertest.LastUsage(evs)
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 10, Out: 4, CacheRead: 6, CacheWrite: 2}) || u[0].StopReason != "end_turn" {
		t.Fatalf("usage %+v", u)
	}
	seen := map[string]bool{}
	var cwd, tool bool
	for _, e := range evs {
		if seen[e.Key] {
			t.Fatalf("duplicate key %s", e.Key)
		}
		seen[e.Key] = true
		cwd = cwd || (e.Type == "session" && e.Cwd == "/home/demo/a")
		tool = tool || (e.Type == "tool" && e.Tool.Summary == "ls")
	}
	if !cwd || !tool {
		t.Fatalf("cwd %v tool %v", cwd, tool)
	}
}

// A corrupt json document leaves an mtime-only session instead of failing.
func TestCorruptDocument(t *testing.T) {
	home := t.TempDir()
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "amp", "threads", "T-bad-1.json"), "{not json")
	if d := New().Detect(harness.Env{Home: home}); d.State != "ok" {
		t.Fatalf("detect %+v", d)
	}
	evs := adaptertest.NewHomeScanner(New(), home).Scan()
	if len(evs) != 1 || evs[0].Key != "amp:T-bad-1:mtime" {
		t.Fatalf("%+v", evs)
	}
}

// R68-02: usage without timestamps keeps its first-seen time across rewrites.
func TestFirstSeenTimeAcrossRewrites(t *testing.T) {
	ref := adapters.SourceRef{Kind: "json", SessionHint: "T-1", Path: "/x/T-1.json"}
	obj := map[string]any{"messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "hi"}}}, map[string]any{"role": "assistant", "messageId": 1, "usage": map[string]any{"inputTokens": 10, "outputTokens": 2}, "content": []any{}}}}
	fs := &adapters.FileState{}
	ts := func(mtime float64) []float64 {
		var out []float64
		for _, e := range New().Parse(ref, adaptertest.Objs(obj), &adapters.ParseCtx{MtimeMs: mtime, FileState: fs}) {
			if e.Type == "usage" {
				out = append(out, e.Ts)
			}
		}
		return out
	}
	a := ts(1.7e12)
	b := ts(1.7e12 + 3*86400e3)
	if len(a) != 1 || len(b) != 1 || a[0] != b[0] {
		t.Fatalf("%v %v", a, b)
	}
}

// D1: same-name tool calls without an id keep distinct keys, stable across re-reads.
func TestSameNameToolsDistinctStableKeys(t *testing.T) {
	ref := adapters.SourceRef{Path: "/x/T-1.json", Kind: "json", SessionHint: "T-1"}
	twoBash := []any{map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{"command": "ls"}}, map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{"command": "pwd"}}}
	keys := func() []string {
		var out []string
		recs := adaptertest.Objs(map[string]any{"id": "T-1", "created": 1.7e12, "messages": []any{map[string]any{"role": "assistant", "messageId": 1, "content": twoBash}}})
		for _, e := range New().Parse(ref, recs, &adapters.ParseCtx{Now: 1.7e12, MtimeMs: 1.7e12, FileState: &adapters.FileState{}}) {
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

func TestMissingHomeAndXDG(t *testing.T) {
	env := harness.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux"}
	a := New()
	if a.Detect(env).State != "absent" || len(a.Discover(env, adapters.DiscoverOpts{})) != 0 {
		t.Fatal("missing home")
	}
	xdg := filepath.Join(t.TempDir(), "xdg")
	env.Vars = map[string]string{"XDG_DATA_HOME": xdg}
	if r := a.Roots(env); len(r) != 1 || r[0] != filepath.Join(xdg, "amp", "threads") {
		t.Fatalf("roots %v", r)
	}
}
