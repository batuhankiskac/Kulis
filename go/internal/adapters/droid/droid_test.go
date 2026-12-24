package droid

import (
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

func iso(d float64) string { return adaptertest.ISO(jsx.NowMs() - 60000 + d) }

// adapters-more: jsonl activity + cumulative settings.json usage + explicit parent
func TestJSONLAndSettings(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".factory", "sessions", "-home-demo-d")
	sid := "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
	parent := "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"
	adaptertest.WriteFixture(t, filepath.Join(dir, sid+".jsonl"), adaptertest.JSONLines(
		map[string]any{"type": "session_start", "id": sid, "title": "Worker: explore", "cwd": "/home/demo/d", "callingSessionId": parent},
		map[string]any{"type": "message", "id": "x1", "timestamp": iso(0), "message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "<system-reminder>skip</system-reminder>"}, map[string]any{"type": "text", "text": "look"}}}},
		map[string]any{"type": "message", "id": "x2", "timestamp": iso(5), "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "tool_use", "id": "tu1", "name": "Grep", "input": map[string]any{"pattern": "foo"}}}}},
	))
	adaptertest.WriteFixture(t, filepath.Join(dir, sid+".settings.json"), map[string]any{"model": "auto", "effectiveFactoryRouterModel": map[string]any{"modelId": "claude-y"},
		"tokenUsage": map[string]any{"inputTokens": 50, "outputTokens": 20, "cacheCreationTokens": 5, "cacheReadTokens": 9, "thinkingTokens": 4}})
	evs := adaptertest.NewHomeScanner(New(), home).Scan()
	u := adaptertest.LastUsage(evs)
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 50, Out: 24, CacheRead: 9, CacheWrite: 5}) || u[0].Model != "claude-y" {
		t.Fatalf("usage %+v", u)
	}
	var sess, tool, msg bool
	for _, e := range evs {
		sess = sess || (e.Type == "session" && e.ParentSessionID == parent && e.Cwd == "/home/demo/d")
		tool = tool || (e.Type == "tool" && e.Tool.Name == "Grep")
		msg = msg || (e.Type == "message" && e.Text == "look")
	}
	if !sess || !tool || !msg {
		t.Fatalf("session %v tool %v message %v: %+v", sess, tool, msg, evs)
	}
}

func parse(recs []adapters.Record, ref adapters.SourceRef) []event.Event {
	return New().Parse(ref, recs, &adapters.ParseCtx{Now: 1.7e12, MtimeMs: 1.7e12, FileState: &adapters.FileState{}})
}

// R7-07: a reminder block before the real prompt block does not drop the user message.
func TestReminderBlockKeepsPrompt(t *testing.T) {
	ref := adapters.SourceRef{Path: "/h/.factory/sessions/s1.jsonl", Kind: "jsonl", SessionHint: "s1"}
	rec := func(id string, blocks ...string) []adapters.Record {
		var c []any
		for _, b := range blocks {
			c = append(c, map[string]any{"type": "text", "text": b})
		}
		return adaptertest.Objs(map[string]any{"type": "message", "id": id, "timestamp": "2026-01-01T00:00:00Z", "message": map[string]any{"role": "user", "content": c}})
	}
	var msgs []event.Event
	for _, e := range parse(rec("1", "<system-reminder>x</system-reminder>", "real question"), ref) {
		if e.Type == "message" {
			msgs = append(msgs, e)
		}
	}
	if len(msgs) != 1 || msgs[0].Text != "real question" {
		t.Fatalf("%+v", msgs)
	}
	for _, e := range parse(rec("2", "<system-reminder>x</system-reminder>"), ref) {
		if e.Type == "message" {
			t.Fatalf("reminder-only message emitted: %+v", e)
		}
	}
}

// D1: same-name tool calls without an id keep distinct keys, stable across re-reads.
func TestSameNameToolsDistinctStableKeys(t *testing.T) {
	ref := adapters.SourceRef{Path: "/x/s1.jsonl", Kind: "jsonl", SessionHint: "s1"}
	twoBash := []any{map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{"command": "ls"}}, map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{"command": "pwd"}}}
	keys := func() []string {
		var out []string
		for _, e := range parse(adaptertest.Objs(map[string]any{"type": "message", "id": "m1", "message": map[string]any{"role": "assistant", "content": twoBash}}), ref) {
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

func TestMissingHome(t *testing.T) {
	env := harness.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux"}
	a := New()
	if a.ID() != ID || a.Label() == "" || a.Confidence() != "from docs" || len(a.Color()) != 7 {
		t.Fatal("metadata")
	}
	if a.Detect(env).State != "absent" || len(a.Discover(env, adapters.DiscoverOpts{})) != 0 || len(a.Roots(env)) == 0 {
		t.Fatal("missing home")
	}
}
