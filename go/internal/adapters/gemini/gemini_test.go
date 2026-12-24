package gemini

// Ports of the gemini cases in the original JS test adapters-more.

import (
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
)

const now = 1768471200000.0

type m = map[string]any

func iso() string { return time.UnixMilli(int64(now - 60000)).UTC().Format("2006-01-02T15:04:05.000Z") }

func scan(t *testing.T, home string) []event.Event {
	t.Helper()
	s := adaptertest.NewScanner(New(), harness.Env{Home: home, Platform: "linux", Now: now})
	return s.Scan()
}

func of(evs []event.Event, sid string) []event.Event {
	var out []event.Event
	for _, e := range evs {
		if e.SessionID == sid {
			out = append(out, e)
		}
	}
	return out
}

func TestMissingHome(t *testing.T) {
	env := harness.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux", Now: now}
	if New().Detect(env).State != "absent" || len(New().Discover(env, adapters.DiscoverOpts{})) != 0 {
		t.Fatal("missing home must be absent")
	}
}

func TestEnvelopeDuplicatesSubagentLegacy(t *testing.T) {
	home := t.TempDir()
	chats := filepath.Join(home, ".gemini", "tmp", "proj", "chats")
	sid := "abcd1234-aaaa-bbbb-cccc-000000000000"
	msg := func(id string, o m) m {
		out := m{"id": id, "timestamp": iso()}
		for k, v := range o {
			out[k] = v
		}
		return out
	}
	g1 := msg("g1", m{"type": "gemini", "content": "a", "model": "gemini-x", "tokens": m{"input": 100, "output": 10, "cached": 40, "thoughts": 3, "tool": 2, "total": 115}})
	g1b := msg("g1", m{"type": "gemini", "content": "a", "model": "gemini-x", "tokens": m{"input": 100, "output": 10, "cached": 40, "thoughts": 3, "tool": 2, "total": 115},
		"toolCalls": []any{m{"id": "t1", "name": "read_file", "args": m{"absolute_path": "/home/demo/g/a.txt"}}}})
	adaptertest.WriteFixture(t, filepath.Join(chats, "session-2026-01-15T10-00-abcd1234.jsonl"), adaptertest.JSONLines([]any{
		m{"sessionId": sid, "projectHash": "h", "startTime": iso(), "lastUpdated": iso(), "kind": "main", "directories": []any{"/home/demo/g"}},
		m{"$set": m{"messages": []any{msg("u1", m{"type": "user", "content": []any{m{"text": "hello"}}})}, "lastUpdated": iso()}},
		g1, g1b,
		m{"$set": m{"summary": "Gemini summary"}},
		m{"$patch": m{"id": "g1"}},
	}...))
	adaptertest.WriteFixture(t, filepath.Join(chats, sid, "sub-0001.jsonl"), adaptertest.JSONLines([]any{
		m{"sessionId": "sub-0001", "projectHash": "h", "startTime": iso(), "lastUpdated": iso(), "kind": "subagent"},
		msg("sg1", m{"type": "gemini", "content": "x", "model": "gemini-y", "tokens": m{"input": 5, "output": 1, "cached": 0, "total": 6}}),
	}...))
	adaptertest.WriteFixture(t, filepath.Join(chats, "session-2026-01-14T09-00-eeee5555.json"), m{"sessionId": "legacy-1", "projectHash": "h", "startTime": iso(), "lastUpdated": iso(),
		"messages": []any{msg("lg1", m{"type": "gemini", "content": "z", "model": "gemini-x", "tokens": m{"input": 7, "output": 2, "cached": 0, "total": 9}})}})
	evs := scan(t, home)
	main := of(evs, sid)
	u := adaptertest.LastUsage(main)
	if len(u) != 1 {
		t.Fatalf("rewritten message keeps one key: %d", len(u))
	}
	if tk := *u[0].Tokens; tk.In != 60 || tk.Out != 15 || tk.CacheRead != 40 || tk.CacheWrite != 0 {
		t.Errorf("tokens %+v", tk)
	}
	var tool, user, title bool
	cwd := ""
	for _, e := range main {
		tool = tool || (e.Type == "tool" && e.Tool.Name == "read_file")
		user = user || (e.Type == "message" && e.Role == "user" && e.Text == "hello")
		title = title || (e.Type == "title" && e.Title == "Gemini summary")
		if e.Type == "session" && cwd == "" {
			cwd = e.Cwd
		}
	}
	if !tool || !user || !title || cwd != "/home/demo/g" {
		t.Errorf("tool=%v user=%v title=%v cwd=%q", tool, user, title, cwd)
	}
	sub := of(evs, "sub-0001")
	if len(sub) == 0 {
		t.Fatal("no subagent events")
	}
	for _, e := range sub {
		if e.ParentSessionID != sid {
			t.Errorf("subagent event without parent: %+v", e)
		}
	}
	if got := adaptertest.Sum(of(evs, "legacy-1"), "in"); got != 7 {
		t.Errorf("legacy in = %d", got)
	}
}

// R75-02: a file seen truncated to empty mid-rewrite does not spawn a phantom short-id session.
func TestTruncatedRewriteNoPhantom(t *testing.T) {
	home := t.TempDir()
	f := filepath.Join(home, ".gemini", "tmp", "proj", "chats", "session-2026-12-08T10-00-abcd1234.jsonl")
	lines := []any{m{"sessionId": "11111111-2222-3333-4444-555555555555", "startTime": iso(), "directories": []any{"/w"}}, m{"id": "m1", "type": "user", "timestamp": iso(), "content": "hi"}}
	s := adaptertest.NewScanner(New(), harness.Env{Home: home, Platform: "linux", Now: now})
	adaptertest.WriteFixture(t, f, adaptertest.JSONLines(lines...))
	all := s.Scan()
	adaptertest.WriteFixture(t, f, "")
	all = append(all, s.Scan()...)
	adaptertest.WriteFixture(t, f, adaptertest.JSONLines(lines...))
	all = append(all, s.Scan()...)
	ids := map[string]bool{}
	for _, e := range all {
		ids[e.SessionID] = true
	}
	if len(ids) != 1 || !ids["11111111-2222-3333-4444-555555555555"] {
		t.Fatalf("session ids %v", ids)
	}
}

func TestWindowsDirectoryIsCwd(t *testing.T) {
	home := t.TempDir()
	f := filepath.Join(home, ".gemini", "tmp", "proj", "chats", "session-2026-12-08T10-00-abcd1234.jsonl")
	sid := "11111111-2222-3333-4444-555555555556"
	adaptertest.WriteFixture(t, f, adaptertest.JSONLines([]any{m{"sessionId": sid, "startTime": iso(), "directories": []any{`relative\dir`, `C:\Users\demo\proj`}}, m{"id": "m1", "type": "user", "timestamp": iso(), "content": "hi"}}...))
	for _, e := range scan(t, home) {
		if e.Type == "session" {
			if e.Cwd != `C:\Users\demo\proj` {
				t.Fatalf("cwd %q", e.Cwd)
			}
			return
		}
	}
	t.Fatal("no session event")
}

func TestGarbageNeverPanics(t *testing.T) {
	junk := adaptertest.Records(`null`, `42`, `"x"`, `[]`, `{"type":7}`, `{"messages":"no"}`, `{"messages":[1,{"type":"gemini","tokens":[],"toolCalls":{}}]}`,
		`{"$set":null}`, `{"$set":{"messages":[null]}}`, `{"sessionId":5}`)
	for _, kind := range []string{"jsonl", "json", "mtime"} {
		ref := adapters.SourceRef{Path: "/tmp/x/y.json", Kind: kind, SessionHint: "h", ParentHint: "p"}
		if evs := New().Parse(ref, junk, &adapters.ParseCtx{Now: now, MtimeMs: now, FileState: &adapters.FileState{}}); len(evs) == 0 {
			t.Errorf("%s: no events", kind)
		}
		New().Parse(ref, nil, nil)
	}
}
