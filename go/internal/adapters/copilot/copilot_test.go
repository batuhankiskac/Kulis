package copilot

// Ports of the copilot cases in the original JS test adapters-more and the original JS test bughunt-r2-adapters.

import (
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
)

const now = 1768471200000.0 // 2026-01-15T10:00:00Z

func iso(d float64) string {
	return time.UnixMilli(int64(now - 60000 + d)).UTC().Format("2006-01-02T15:04:05.000Z")
}

func recs(objs ...any) []adapters.Record { return adaptertest.Objs(objs...) }

type m = map[string]any

func ev(id, typ string, data any, d float64) m {
	return m{"id": id, "type": typ, "timestamp": iso(d), "data": data}
}

func TestMissingHome(t *testing.T) {
	a := New()
	env := harness.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux", Now: now}
	if a.Detect(env).State != "absent" || len(a.Discover(env, adapters.DiscoverOpts{})) != 0 || a.Roots(env) == nil {
		t.Fatal("missing home must be absent with no refs")
	}
}

func TestShutdownTotalsWithoutDoubleCounting(t *testing.T) {
	home := t.TempDir()
	sid := "55555555-5555-4555-8555-555555555555"
	adaptertest.WriteFixture(t, filepath.Join(home, ".copilot", "session-state", sid, "events.jsonl"), adaptertest.JSONLines([]any{
		ev("e1", "session.start", m{"sessionId": sid, "selectedModel": "gpt-x", "context": m{"cwd": "/home/demo/c"}}, 0),
		ev("e2", "user.message", m{"content": "fix it"}, 1),
		ev("e3", "assistant.message", m{"messageId": "m1", "content": "working", "outputTokens": 40, "toolRequests": []any{}}, 2),
		ev("e4", "tool.execution_start", m{"toolCallId": "tc1", "toolName": "bash", "arguments": m{"command": "npm test"}}, 3),
		ev("e5", "session.shutdown", m{"shutdownType": "routine", "modelMetrics": m{"gpt-x": m{"usage": m{"inputTokens": 1000, "cacheReadTokens": 300, "cacheWriteTokens": 100, "outputTokens": 100, "reasoningTokens": 7}}}}, 4),
	}...))
	env := harness.Env{Home: home, Platform: "linux", Now: now}
	s := adaptertest.NewScanner(New(), env)
	if New().Detect(env).State != "ok" {
		t.Fatal("detect")
	}
	evs := s.Scan()
	if got := adaptertest.Sum(evs, "out"); got != 100 {
		t.Errorf("out = %d, want exact 100 (not 140)", got)
	}
	if got := adaptertest.Sum(evs, "in"); got != 600 {
		t.Errorf("in = %d, want 600", got)
	}
	if got := adaptertest.Sum(evs, "cacheRead"); got != 300 {
		t.Errorf("cacheRead = %d", got)
	}
	var tool, end bool
	cwd := ""
	for _, e := range evs {
		tool = tool || (e.Type == "tool" && e.Tool.Summary == "npm test")
		end = end || (e.Type == "end" && e.StopReason == "end_turn")
		if e.Type == "session" && cwd == "" {
			cwd = e.Cwd
		}
	}
	if !tool || !end || cwd != "/home/demo/c" {
		t.Errorf("tool=%v end=%v cwd=%q", tool, end, cwd)
	}
}

func parse(records []adapters.Record, fs *adapters.FileState) []event.Event {
	return New().Parse(adapters.SourceRef{Path: "/x/s1/events.jsonl", Kind: "jsonl", SessionHint: "s1"}, records,
		&adapters.ParseCtx{MtimeMs: 1.7e12, Now: 1.7e12, FileState: fs})
}

// D2: streamed output keyed by selectedModel 'auto' is not counted again under the metrics key.
func TestStreamedOutputUnderOtherModelName(t *testing.T) {
	evs := parse(recs(
		m{"type": "session.start", "id": "e0", "data": m{"selectedModel": "auto"}},
		m{"type": "assistant.message", "id": "e2", "data": m{"messageId": "mm", "outputTokens": 50}},
		m{"type": "session.shutdown", "id": "e5", "data": m{"modelMetrics": m{"claude-sonnet-4.5": m{"usage": m{"inputTokens": 10, "outputTokens": 50}}}}},
	), &adapters.FileState{})
	var out int64
	for _, e := range evs {
		if e.Type == "usage" {
			out += e.Tokens.Out
		}
	}
	if out != 50 {
		t.Fatalf("out = %d, want 50", out)
	}
}

// R74-02: a rewritten events.jsonl starts the adapter state fresh, so the shutdown remainder is not lost.
func TestRewrittenFileStartsFresh(t *testing.T) {
	home := t.TempDir()
	f := filepath.Join(home, ".copilot", "session-state", "sess-r74", "events.jsonl")
	live := []any{
		m{"id": "a", "type": "session.start", "timestamp": iso(0), "data": m{"selectedModel": "gpt-5"}},
		m{"id": "b", "type": "assistant.message", "timestamp": iso(1000), "data": m{"messageId": "m1", "outputTokens": 100}},
		m{"id": "c", "type": "assistant.message", "timestamp": iso(2000), "data": m{"messageId": "m2", "outputTokens": 100}},
	}
	s := adaptertest.NewScanner(New(), harness.Env{Home: home, Platform: "linux", Now: now})
	adaptertest.WriteFixture(t, f, adaptertest.JSONLines(live...))
	all := s.Scan()
	adaptertest.WriteFixture(t, f, adaptertest.JSONLines(live[:1]...))
	all = append(all, s.Scan()...)
	adaptertest.WriteFixture(t, f, adaptertest.JSONLines(append(append([]any{}, live...), m{"id": "z", "type": "session.shutdown", "timestamp": iso(3000),
		"data": m{"modelMetrics": m{"gpt-5": m{"usage": m{"inputTokens": 5, "outputTokens": 300}}}}})...))
	all = append(all, s.Scan()...)
	if got := adaptertest.Sum(all, "out"); got != 300 {
		t.Fatalf("out = %d, want 300", got)
	}
}

func TestGarbageNeverPanics(t *testing.T) {
	junk := adaptertest.Records(`null`, `42`, `"x"`, `[]`, `[1,2]`, `{"type":7}`, `{"messages":"no"}`, `{"payload":5}`,
		`{"type":"x","data":5}`, `{"type":"session.shutdown","data":{"modelMetrics":{"2":{"usage":{}},"a":1,"1":{"usage":{"outputTokens":"9"}}}}}`)
	for _, kind := range []string{"jsonl", "json", "mtime"} {
		ref := adapters.SourceRef{Path: "/tmp/x/y." + kind, Kind: kind, SessionHint: "h"}
		evs := New().Parse(ref, junk, &adapters.ParseCtx{Now: now, MtimeMs: now, FileState: &adapters.FileState{}})
		if len(evs) == 0 {
			t.Errorf("%s: no events", kind)
		}
		New().Parse(ref, nil, &adapters.ParseCtx{Now: now})
		New().Parse(ref, nil, nil)
	}
}

// Object.entries order: integer-like model keys come first, ascending.
func TestShutdownEntryOrder(t *testing.T) {
	evs := parse(recs(m{"type": "session.shutdown", "id": "e", "data": m{"modelMetrics": m{"b": m{"usage": m{"inputTokens": 1}}, "10": m{"usage": m{"inputTokens": 1}}, "2": m{"usage": m{"inputTokens": 1}}}}}), &adapters.FileState{})
	var models []string
	for _, e := range evs {
		if e.Type == "usage" {
			models = append(models, e.Model)
		}
	}
	if len(models) != 3 || models[0] != "2" || models[1] != "10" || models[2] != "b" {
		t.Fatalf("order %v", models)
	}
}
