package kilo

import (
	"fmt"
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

// adapters-more: v7 kilo.db through the opencode reader and legacy task files through the cline parser.
func TestDBAndLegacyTasks(t *testing.T) {
	home := t.TempDir()
	now := int64(jsx.NowMs())
	adaptertest.ExecDB(t, filepath.Join(home, ".local", "share", "kilo", "kilo.db"),
		"CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)",
		"CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
		fmt.Sprintf("INSERT INTO session VALUES ('k1', NULL, '/home/demo/k', 'Kilo', %d, %d)", now-9000, now-8000),
		fmt.Sprintf(`INSERT INTO message VALUES ('m1', 'k1', %d, %d, '{"role":"assistant","modelID":"km","tokens":{"input":3,"output":2,"cache":{"read":0,"write":0}}}')`, now-9000, now-8000))
	adaptertest.WriteFixture(t, filepath.Join(home, ".config", "Code", "User", "globalStorage", "kilocode.kilo-code", "tasks", "legacy-task-9", "ui_messages.json"),
		[]any{map[string]any{"ts": now - 5000, "type": "say", "say": "api_req_started", "text": `{"tokensIn":11,"tokensOut":1}`}})
	a := New()
	if d := a.Detect(harness.Env{Home: home}); d.State != "ok" {
		t.Fatalf("detect %+v", d)
	}
	evs := adaptertest.NewHomeScanner(a, home).Scan()
	in := map[string]int64{}
	for _, e := range adaptertest.LastUsage(evs) {
		in[e.SessionID] += e.Tokens.In
	}
	if in["k1"] != 3 || in["legacy-task-9"] != 11 {
		t.Fatalf("tokens %v", in)
	}
	for _, e := range evs {
		if e.Harness != ID {
			t.Fatalf("harness %q", e.Harness)
		}
	}
	for _, r := range a.Discover(harness.Env{Home: home}, adapters.DiscoverOpts{}) {
		if filepath.Ext(r.Path) != ".json" {
			t.Fatalf("non-json ref %s", r.Path)
		}
	}
}

func TestDetectStates(t *testing.T) {
	home := t.TempDir()
	a := New()
	if d := a.Detect(harness.Env{Home: home}); d.State != "absent" {
		t.Fatalf("%+v", d)
	}
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "kilo", "storage", "x.json"), "{}")
	if d := a.Detect(harness.Env{Home: home}); d.State != "ok" || d.Reason == "" {
		t.Fatalf("legacy storage under an existing kilo root: %+v", d) // extraDetect (root present) wins over unknown-format
	}
}
