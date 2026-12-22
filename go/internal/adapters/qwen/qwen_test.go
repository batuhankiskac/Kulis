package qwen

// Port of the qwen case in the original JS test adapters-more (plus the garbage/missing-home checks).

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/adapters/vibe/vibetest"
)

const now = 1768471200000.0

type m = map[string]any

func iso() string { return time.UnixMilli(int64(now - 60000)).UTC().Format("2006-01-02T15:04:05.000Z") }

func TestMissingHome(t *testing.T) {
	env := adapters.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux", Now: now}
	if New().Detect(env).State != "absent" || len(New().Discover(env, adapters.DiscoverOpts{})) != 0 {
		t.Fatal("missing home must be absent")
	}
}

func TestUsageToolsTitleParent(t *testing.T) {
	home := t.TempDir()
	sid := "44444444-4444-4444-8444-444444444444"
	rec := func(o m) m {
		out := m{"sessionId": sid, "cwd": "/home/demo/q", "timestamp": iso(), "version": "1"}
		for k, v := range o {
			out[k] = v
		}
		return out
	}
	lines := []any{
		rec(m{"uuid": "u1", "parentUuid": nil, "type": "user", "message": m{"role": "user", "parts": []any{m{"text": "do it"}}}}),
		rec(m{"uuid": "a1", "parentUuid": "u1", "type": "assistant", "model": "qwen3-coder", "message": m{"role": "model", "parts": []any{m{"text": "ok"}, m{"functionCall": m{"name": "run_shell_command", "args": m{"command": "ls"}}}}},
			"usageMetadata": m{"promptTokenCount": 100, "candidatesTokenCount": 20, "cachedContentTokenCount": 30, "thoughtsTokenCount": 5}}),
		rec(m{"uuid": "s1", "type": "system", "subtype": "custom_title", "systemPayload": m{"customTitle": "Qwen title"}}),
		rec(m{"uuid": "s2", "type": "system", "subtype": "parent_session", "systemPayload": m{"parentSessionId": "parent-1"}}),
	}
	lines = append(lines, lines[1]) // replayed record
	f := filepath.Join(home, ".qwen", "projects", "-home-demo-q", "chats", sid+".jsonl")
	if err := vibetest.Put(f, lines); err != nil {
		t.Fatal(err)
	}
	s := &vibetest.Scanner{Ad: New(), Env: adapters.Env{Home: home, Platform: "linux", Now: now}}
	evs := s.Scan()
	u := vibetest.Usage(evs)
	if len(u) != 1 {
		t.Fatalf("usage events %d", len(u))
	}
	if tk := *u[0].Tokens; tk.In != 70 || tk.Out != 25 || tk.CacheRead != 30 || tk.CacheWrite != 0 || u[0].Model != "qwen3-coder" {
		t.Errorf("usage %+v %s", tk, u[0].Model)
	}
	var tool, title, parent bool
	cwd := ""
	for _, e := range evs {
		tool = tool || (e.Type == "tool" && e.Tool.Name == "run_shell_command" && e.Tool.Summary == "ls")
		title = title || (e.Type == "title" && e.Title == "Qwen title")
		parent = parent || e.ParentSessionID == "parent-1"
		if e.Type == "session" && cwd == "" {
			cwd = e.Cwd
		}
	}
	if !tool || !title || !parent || cwd != "/home/demo/q" {
		t.Errorf("tool=%v title=%v parent=%v cwd=%q", tool, title, parent, cwd)
	}
	// The archive directory and sidecars are not sessions.
	if err := os.MkdirAll(filepath.Join(home, ".qwen", "projects", "-home-demo-q", "chats", "archive"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = vibetest.Put(filepath.Join(home, ".qwen", "projects", "-home-demo-q", "chats", "archive", "x.jsonl"), "{}\n")
	for _, r := range New().Discover(s.Env, adapters.DiscoverOpts{SinceMs: 1e12}) {
		if r.SessionHint != sid {
			t.Errorf("unexpected ref %+v", r)
		}
	}
}

func TestGarbageNeverPanics(t *testing.T) {
	junk := adaptertest.Records(`null`, `42`, `"x"`, `[]`, `{"type":7}`, `{"type":"assistant","message":{"parts":[null,{"functionCall":5}]},"usageMetadata":[]}`,
		`{"type":"system","systemPayload":"x"}`)
	for _, kind := range []string{"jsonl", "json", "mtime"} {
		ref := adapters.SourceRef{AdapterID: ID, Path: "/tmp/x/y.jsonl", Kind: kind}
		fs := &adapters.FileState{}
		evs := New().Parse(ref, junk, &adapters.ParseCtx{Now: now, MtimeMs: now, FileState: fs})
		if len(evs) == 0 || evs[0].SessionID != "y" {
			b, _ := json.Marshal(evs)
			t.Errorf("%s: %s", kind, b)
		}
		New().Parse(ref, nil, nil)
	}
}
