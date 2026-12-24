package vibe

// Ports of the vibe cases in the original JS test adapters-more, adapter-degrade, bughunt-r2-adapters (D1, D3),
// open-findings (F1) and bughunt-r25 (R39-02, R40-03, R41-01, R67-04).

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/safe"
)

const now = 1768471200000.0

type m = map[string]any

func iso(d float64) string {
	return time.UnixMilli(int64(now - 60000 + d)).UTC().Format("2006-01-02T15:04:05.000Z")
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestMissingHome(t *testing.T) {
	env := harness.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux", Now: now}
	if New().Detect(env).State != "absent" || len(New().Discover(env, adapters.DiscoverOpts{})) != 0 {
		t.Fatal("missing home must be absent")
	}
	if New().Roots(harness.Env{}) == nil {
		t.Fatal("roots must be a list")
	}
}

func TestOldLayoutShortIDMetaAndMessages(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".vibe", "logs", "session", "session_20260115_100000_abcdef12")
	adaptertest.WriteFixture(t, filepath.Join(dir, "messages.jsonl"), adaptertest.JSONLines([]any{
		m{"role": "user", "content": "hello", "message_id": "m1"},
		m{"role": "assistant", "content": "hi", "message_id": "m2", "tool_calls": []any{m{"id": "tc1", "function": m{"name": "read_file", "arguments": `{"path":"a.py"}`}}}},
	}...))
	adaptertest.WriteFixture(t, filepath.Join(dir, "meta.json"), m{"session_id": "abcdef12-0000-4000-8000-000000000000", "parent_session_id": "12345678-0000-4000-8000-000000000000",
		"start_time": iso(0), "end_time": iso(9000), "title": "Vibe session", "environment": m{"working_directory": "/home/demo/v"},
		"config": m{"active_model": "alias", "model_name": "devstral-x"}, "stats": m{"session_prompt_tokens": 500, "session_completion_tokens": 40, "session_cached_tokens": 100}})
	adaptertest.WriteFixture(t, filepath.Join(home, ".vibe", "logs", "session", "active", "lock.json"), "{}")
	env := harness.Env{Home: home, Platform: "linux", Now: now}
	if d := New().Detect(env); d.State != "ok" || !strings.Contains(d.Reason, "from docs") {
		t.Fatalf("detect %+v", d)
	}
	evs := adaptertest.NewScanner(New(), env).Scan()
	var meta *event.Event
	tool := false
	for i, e := range evs {
		if e.SessionID != "abcdef12" {
			t.Errorf("session id %q", e.SessionID)
		}
		if e.Key == "vibe:abcdef12:meta" {
			meta = &evs[i]
		}
		tool = tool || (e.Type == "tool" && e.Tool.Name == "read_file" && e.Tool.Summary == "a.py")
	}
	if meta == nil || meta.ParentSessionID != "12345678" || meta.Cwd != "/home/demo/v" || meta.Title != "Vibe session" {
		t.Fatalf("meta %+v", meta)
	}
	u := adaptertest.LastUsage(evs)
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 400, Out: 40, CacheRead: 100}) || u[0].Model != "devstral-x" {
		t.Fatalf("usage %+v", u)
	}
	if !tool {
		t.Error("no read_file tool")
	}
}

// Any folder named "unified" above the session folder (a home folder, say) made every old session a unified one.
func TestHomeNamedUnified(t *testing.T) {
	home := filepath.Join(t.TempDir(), "unified")
	adaptertest.WriteFixture(t, filepath.Join(home, ".vibe", "logs", "session", "session_20260115_100000_abcdef12", "meta.json"),
		m{"session_id": "abcdef12-0000", "start_time": iso(0), "stats": m{"session_prompt_tokens": 7}})
	evs := adaptertest.NewScanner(New(), harness.Env{Home: home, Platform: "linux", Now: now}).Scan()
	if u := adaptertest.LastUsage(evs); len(u) != 1 || u[0].Tokens.In != 7 {
		t.Fatalf("events %+v", evs)
	}
}

func TestUnifiedLayout(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".vibe", "logs", "session")
	sid := "745e6275-7158-4ae8-aa9e-eac0b48b7400"
	dir := filepath.Join(root, "unified", sid)
	tm := safe.ParseDate(iso(0))
	sess := func(in, out, cached int, status string, upd float64) m {
		return m{"id": sid, "parentSessionId": nil, "title": "Paraya Bak project", "status": m{"type": status}, "createdAt": tm, "updatedAt": upd,
			"tokenUsage": m{"inputTokens": in, "outputTokens": out, "cachedInputTokens": cached}}
	}
	adaptertest.WriteFixture(t, filepath.Join(dir, "listing-summary.json"), m{"summary_version": 1, "entry": m{"session": sess(1000, 50, 800, "idle", tm+1000), "metadata": m{"cwd": "/home/demo/v", "active_model": "mistral-x-flash"}}})
	adaptertest.WriteFixture(t, filepath.Join(dir, "meta.json"), m{"session_id": sid, "start_time": iso(0), "config": m{"model_name": "mistral-x-flash"}, "environment": m{"working_directory": "/home/demo/v"}})
	fx := func(op, st string, upd float64) m {
		return m{"op": op, "entry": m{"id": "effect-a1", "type": "effect", "title": "file_system.bash", "toolCallId": "c1", "generationStatus": st, "createdAt": tm + 10, "updatedAt": upd, "detail": m{"input": m{"command": "ls -la"}}}}
	}
	adaptertest.WriteFixture(t, filepath.Join(dir, "journal", "0000000000000001.jsonl"), adaptertest.JSONLines([]any{
		m{"type": "core_input", "payload": m{}},
		m{"type": "projection_delta", "payload": m{"delta": []any{fx("append_entry", "in_progress", tm+10)}}},
		m{"type": "projection_delta", "payload": m{"delta": []any{fx("replace_entry", "completed", tm+20)}}},
		m{"type": "projection_delta", "payload": m{"delta": []any{m{"op": "append_entry", "entry": m{"id": "assistant-1", "type": "message", "role": "assistant", "content": []any{m{"text": "done"}}, "createdAt": tm + 30}}}}},
		m{"type": "projection_delta", "payload": m{"delta": []any{m{"op": "set_envelope", "state": m{"session": sess(2000, 90, 1500, "running", tm+2000)}}}}},
	}...))
	child := filepath.Join(root, "unified", "child-0d4f05aeae6166d3ed4d2585")
	adaptertest.WriteFixture(t, filepath.Join(child, "listing-summary.json"), m{"entry": m{"session": m{"id": "child-0d4f05aeae6166d3ed4d2585", "parentSessionId": sid, "title": "lane",
		"status": m{"type": "idle"}, "createdAt": tm, "updatedAt": tm, "tokenUsage": m{"inputTokens": 10, "outputTokens": 2, "cachedInputTokens": 0}}, "metadata": m{}}})
	for _, f := range []string{"chunks/ab.json", "generations/0001/manifest.json", "history-index/x.json", "context-breakdown.json", "owner.json"} {
		adaptertest.WriteFixture(t, filepath.Join(dir, filepath.FromSlash(f)), m{})
	}
	adaptertest.WriteFixture(t, filepath.Join(root, "plugins", "packages", "d3", "abc", "plugin.json"), m{})
	// Discovery is newest-first by mtime: give the files distinct mtimes in write order, since a coarse clock
	// (Windows) can stamp files written back to back alike.
	stamp := time.Now().Add(-time.Hour)
	for _, f := range []string{filepath.Join(dir, "listing-summary.json"), filepath.Join(dir, "meta.json"),
		filepath.Join(dir, "journal", "0000000000000001.jsonl"), filepath.Join(child, "listing-summary.json")} {
		stamp = stamp.Add(time.Second)
		must(t, os.Chtimes(f, stamp, stamp))
	}
	env := harness.Env{Home: home, Platform: "linux", Now: now}
	if d := New().Detect(env); !strings.Contains(d.Reason, "unified") {
		t.Fatalf("detect %+v", d)
	}
	evs := adaptertest.NewScanner(New(), env).Scan()
	ids := map[string]bool{}
	for _, e := range evs {
		ids[e.SessionID] = true
	}
	if !reflect.DeepEqual(ids, map[string]bool{sid: true, "child-0d4f05aeae6166d3ed4d2585": true}) {
		t.Fatalf("sessions %v", ids)
	}
	var newest *event.Event
	idleStop := false
	for i, e := range evs {
		if e.Type != "usage" || e.SessionID != sid {
			continue
		}
		if e.Key != "vibe:"+sid+":usage" {
			t.Errorf("usage key %s", e.Key)
		}
		if newest == nil || e.Ts > newest.Ts {
			newest = &evs[i]
		}
		if e.Ts == tm+1000 && e.StopReason == "end_turn" {
			idleStop = true
		}
	}
	if newest == nil || *newest.Tokens != (event.Tokens{In: 500, Out: 90, CacheRead: 1500}) || !idleStop {
		t.Fatalf("newest %+v idle %v", newest, idleStop)
	}
	toolKeys := map[string]bool{}
	var progress, done bool
	childParent := ""
	for _, e := range evs {
		if e.Type == "tool" {
			toolKeys[e.Key] = true
			if e.Tool.Name != "bash" || e.Tool.Summary != "ls -la" {
				t.Errorf("tool %+v", e.Tool)
			}
		}
		progress = progress || (e.Type == "progress" && e.CallID == "c1")
		done = done || (e.Type == "message" && e.Text == "done")
		if e.SessionID != sid && e.Type == "session" && childParent == "" {
			childParent = e.ParentSessionID
		}
	}
	if !reflect.DeepEqual(toolKeys, map[string]bool{"vibe:" + sid + ":fx:effect-a1": true}) || !progress || !done || childParent != sid {
		t.Fatalf("tools %v progress %v done %v childParent %q", toolKeys, progress, done, childParent)
	}
}

var ref = adapters.SourceRef{Path: "/x/messages.jsonl", Kind: "jsonl", SessionHint: "abcd1234"}

func parse(r adapters.SourceRef, fs *adapters.FileState, mtime float64, objs ...any) []event.Event {
	return New().Parse(r, adaptertest.Objs(objs...), &adapters.ParseCtx{MtimeMs: mtime, Now: mtime, FileState: fs})
}

func toolKeys(evs []event.Event) []string {
	var out []string
	for _, e := range evs {
		if e.Type == "tool" {
			out = append(out, e.Key)
		}
	}
	return out
}

// D1: same-name tool calls without id keep distinct, stable keys.
func TestSameNameToolCallsDistinctKeys(t *testing.T) {
	r := adapters.SourceRef{Path: "/x/s_abcdef12/m.jsonl", Kind: "jsonl", SessionHint: "abcdef12"}
	rec := m{"role": "assistant", "message_id": "a", "tool_calls": []any{m{"function": m{"name": "bash", "arguments": `{"command":"a"}`}}, m{"function": m{"name": "bash", "arguments": `{"command":"b"}`}}}}
	a := toolKeys(parse(r, &adapters.FileState{}, 1.7e12, rec))
	b := toolKeys(parse(r, &adapters.FileState{}, 1.7e12, rec))
	if len(a) != 2 || a[0] == a[1] || !reflect.DeepEqual(a, b) {
		t.Fatalf("keys %v %v", a, b)
	}
}

// D3: usageOf subtracts OpenAI-style cached_tokens from prompt_tokens.
func TestCachedTokensSubtracted(t *testing.T) {
	r := adapters.SourceRef{Path: "/x/s_abcdef12/m.jsonl", Kind: "jsonl", SessionHint: "abcdef12"}
	for _, e := range parse(r, &adapters.FileState{}, 1.7e12, m{"role": "assistant", "content": "a", "usage": m{"prompt_tokens": 100, "cached_tokens": 80, "completion_tokens": 5}}) {
		if e.Type == "usage" {
			if e.Tokens.In != 20 || e.Tokens.CacheRead != 80 || e.Tokens.Out != 5 {
				t.Fatalf("tokens %+v", e.Tokens)
			}
			return
		}
	}
	t.Fatal("no usage")
}

// F1: non-finite and negative counts are sanitised.
func TestTokensSanitised(t *testing.T) {
	recs := adaptertest.Records(`{"role":"assistant","usage":{"input_tokens":1e999,"output_tokens":-9,"cached_tokens":5}}`)
	evs := New().Parse(adapters.SourceRef{Path: "/x/v.jsonl", Kind: "jsonl", SessionHint: "v1"}, recs, &adapters.ParseCtx{Now: 1, FileState: &adapters.FileState{}})
	for _, e := range evs {
		if e.Type == "usage" {
			tk := e.Tokens
			if tk.In < 0 || tk.Out < 0 || tk.CacheRead < 0 || tk.CacheWrite < 0 || tk.In > safe.MaxTokens {
				t.Fatalf("tokens %+v", tk)
			}
			return
		}
	}
	t.Fatal("no usage")
}

// R39-02: a line appended later takes the new mtime, not the first scan time.
func TestAppendedLineTakesNewMtime(t *testing.T) {
	fs := &adapters.FileState{}
	t1, t2 := 1e12, 1e12+15*60000
	parse(ref, fs, t1, m{"role": "user", "content": "hi", "message_id": "a"})
	n := 0
	for _, e := range parse(ref, fs, t2, m{"role": "assistant", "content": "yo", "message_id": "b"}) {
		if e.Type != "session" {
			n++
			if e.Ts != t2 {
				t.Errorf("%s ts %v", e.Key, e.Ts)
			}
		}
	}
	if n == 0 {
		t.Fatal("no events")
	}
}

// R40-03: an untimestamped line between timestamped ones inherits the line before.
func TestUntimestampedLineInheritsPrevious(t *testing.T) {
	t0 := 1e12
	evs := parse(ref, &adapters.FileState{}, t0+86400000,
		m{"role": "user", "content": "a", "message_id": "m1", "timestamp": t0}, m{"role": "assistant", "content": "b", "message_id": "m2"},
		m{"role": "user", "content": "c", "message_id": "m3", "timestamp": t0 + 60000})
	n := 0
	for _, e := range evs {
		if strings.Contains(e.Key, ":m2") {
			n++
			if e.Ts != t0 {
				t.Errorf("%s ts %v", e.Key, e.Ts)
			}
		}
	}
	if n == 0 {
		t.Fatal("no m2 events")
	}
}

// R41-01: untimestamped lines appended in a later scan take the new mtime even after a stamped line.
func TestLaterScanTakesNewMtime(t *testing.T) {
	fs := &adapters.FileState{}
	t0, t5 := 1e12, 1e12+5*3600e3
	parse(ref, fs, t0+1000, m{"role": "user", "content": "a", "message_id": "m1", "timestamp": t0}, m{"role": "assistant", "content": "b", "message_id": "m2"})
	n := 0
	for _, e := range parse(ref, fs, t5, m{"role": "user", "content": "c", "message_id": "m3"}) {
		if strings.Contains(e.Key, ":m3") {
			n++
			if e.Ts != t5 {
				t.Errorf("%s ts %v", e.Key, e.Ts)
			}
		}
	}
	if n == 0 {
		t.Fatal("no m3 events")
	}
}

// R67-04: junk counts emit no phantom usage and cached never exceeds the prompt.
func TestMetaUsageJunkCounts(t *testing.T) {
	r := adapters.SourceRef{Kind: "json", SessionHint: "abcd1234", Path: "/x/meta.json"}
	usage := func(stats m) []event.Event {
		var out []event.Event
		for _, e := range parse(r, &adapters.FileState{}, 1.7e12, m{"session_id": "abcd1234xx", "stats": stats}) {
			if e.Type == "usage" {
				out = append(out, e)
			}
		}
		return out
	}
	if len(usage(m{"session_prompt_tokens": "abc"})) != 0 || len(usage(m{"session_prompt_tokens": -5})) != 0 {
		t.Fatal("phantom usage")
	}
	u := usage(m{"session_prompt_tokens": 100, "session_completion_tokens": 5, "session_cached_tokens": 500})
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 0, Out: 5, CacheRead: 100}) {
		t.Fatalf("usage %+v", u)
	}
}

// AC1: an mtime ref yields a session from the mtime and no usage; garbage never panics.
func TestMtimeFallbackAndGarbage(t *testing.T) {
	n := 1772366400000.0 // 2026-03-01T12:00:00Z
	evs := New().Parse(adapters.SourceRef{Path: "/tmp/nowhere/sess-abc", Kind: "mtime", SessionHint: "sess-abc"}, nil,
		&adapters.ParseCtx{Now: n, MtimeMs: n - 5000, FileState: &adapters.FileState{}})
	if len(evs) == 0 {
		t.Fatal("no mtime session")
	}
	for _, e := range evs {
		if e.Harness != ID || e.Ts > n || e.Ts < n-600000 || e.Type == "usage" {
			t.Errorf("event %+v", e)
		}
	}
	junk := adaptertest.Records(`null`, `42`, `"x"`, `[]`, `[1,2]`, `{"type":7}`, `{"messages":"no"}`, `{"payload":5}`, `{"role":5,"tool_calls":[null,{"function":0,"name":"x"}]}`,
		`{"type":"projection_delta","payload":{"delta":[null,{"op":"set_envelope","state":{"session":[]}},{"entry":{"id":"e","type":"effect","title":"a."}}]}}`)
	for _, kind := range []string{"jsonl", "json", "mtime"} {
		for _, p := range []string{"/tmp/x/y.jsonl", "/tmp/.vibe/logs/session/unified/s/journal/1.jsonl", "/tmp/.vibe/logs/session/unified/s/listing-summary.json", "/tmp/.vibe/logs/session/unified/s/meta.json"} {
			r := adapters.SourceRef{Path: p, Kind: kind, SessionHint: "h"}
			New().Parse(r, junk, &adapters.ParseCtx{Now: n, MtimeMs: n, FileState: &adapters.FileState{}})
			New().Parse(r, nil, nil)
		}
	}
}
