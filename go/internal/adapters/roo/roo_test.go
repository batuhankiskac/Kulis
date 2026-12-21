package roo

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"kulis/internal/adapters/adaptertest"
	"kulis/internal/jsx"
)

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

// adapters-more: Roo task files (Cursor globalStorage) with history_item parent, cwd and one usage event.
func TestHistoryItemParent(t *testing.T) {
	home := t.TempDir()
	now := jsx.NowMs()
	dir := filepath.Join(home, ".config", "Cursor", "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks", "roo-task-0002")
	adaptertest.WriteFixture(t, filepath.Join(dir, "ui_messages.json"), []any{
		map[string]any{"ts": now - 50000, "type": "say", "say": "text", "text": "Implement the widget"},
		map[string]any{"ts": now - 49000, "type": "say", "say": "api_req_started", "text": js(map[string]any{"tokensIn": 100, "tokensOut": 30})},
	})
	adaptertest.WriteFixture(t, filepath.Join(dir, "history_item.json"), map[string]any{"id": "roo-task-0002", "ts": now - 50000, "task": "Child task", "workspace": "/home/demo/r", "parentTaskId": "roo-task-0001"})
	evs := adaptertest.NewHomeScanner(New(), home).Scan(t)
	if len(adaptertest.LastUsage(evs)) != 1 {
		t.Fatalf("usage %+v", evs)
	}
	ok := false
	for _, e := range evs {
		if e.Harness != ID {
			t.Fatalf("harness %q", e.Harness)
		}
		ok = ok || (e.Type == "session" && e.ParentSessionID == "roo-task-0001" && e.Cwd == "/home/demo/r")
	}
	if !ok {
		t.Fatalf("no linked session: %+v", evs)
	}
}
