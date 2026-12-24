package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
)

// R99-B7: a private note edited through another spelling of the vault path was named once the note was deleted.
func TestDrawerDoesNotNameADeletedPrivateNote(t *testing.T) {
	t.Setenv("KULIS_LIVE_LIMITS", "0")
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(home, "notes")
	put := func(p, s string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	note := filepath.Join(root, "Zzplan.md")
	put(note, "---\nprivate: true\n---\nx")
	put(filepath.Join(root, "open.md"), "x")
	cfg, _ := json.Marshal(map[string]any{"path": root, "hidePrivate": true})
	put(filepath.Join(home, ".config", "kulis", "vault.json"), string(cfg))
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	now := jsx.NowMs()
	other := filepath.Join(home, "linked", "Zzplan.md") // the same note through a link
	a.mu.Lock()
	a.ingest([]event.Event{
		{Key: "s", Harness: "claude", SessionID: "s1", Ts: now, Type: "session", Cwd: filepath.Join(home, "proj")},
		{Key: "u", Harness: "claude", SessionID: "s1", Ts: now, Type: "user", Text: "hi"},
		{Key: "t", Harness: "claude", SessionID: "s1", Ts: now, Type: "tool", CallID: "c", Tool: &event.Tool{Name: "Edit", Files: []string{other, filepath.Join(home, "proj", "main.go")}}},
	})
	a.mu.Unlock()
	files := func() string {
		b, _ := json.Marshal(getJSON(t, a.Port(), "/api/session?id=s1")["files"])
		return string(b)
	}
	if s := files(); !strings.Contains(s, "main.go") || strings.Contains(s, "Zzplan") {
		t.Fatalf("while the note exists: %s", s)
	}
	if err := os.Remove(note); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(15 * time.Second); a.vault.Rev() == 0 && time.Now().Before(end); {
		time.Sleep(50 * time.Millisecond)
	}
	if a.vault.Rev() == 0 {
		t.Fatal("the delete was not noticed")
	}
	if s := files(); strings.Contains(s, "Zzplan") {
		t.Errorf("after the delete: %s", s)
	}
}
