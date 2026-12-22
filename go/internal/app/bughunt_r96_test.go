package app

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Regression tests for bug-hunt round 96 and later (see .bughunt/ledger.md).

func writeJSONL(t *testing.T, path string, mtime time.Time, recs ...map[string]any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, r := range recs {
		x, _ := json.Marshal(r)
		b.Write(x)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

// R96-04/05: the initial scan reads the newest file first and one file at a time. The spawning session is newer than the
// sessions it started, so (04) its hints must all survive until their children are read, even past the hint cap, and
// (05) a child that was read before its spawner still gets its handoff edge in the replay.
func TestInitialScanAdoptsWhateverTheFileOrder(t *testing.T) {
	home := t.TempDir()
	iso := func(x time.Time) string { return x.UTC().Format("2006-01-02T15:04:05.000Z") }
	now := time.Now()
	const n = 330
	cwd := "/demo/acme-api"
	claude := func(sid string) string { return filepath.Join(home, ".claude", "projects", "-demo", sid+".jsonl") }
	rec := func(typ string, at time.Time, msg map[string]any) map[string]any {
		return map[string]any{"type": typ, "cwd": cwd, "timestamp": iso(at), "uuid": fmt.Sprint(at.UnixNano()), "message": msg}
	}
	bash := func(id, cmd string) map[string]any {
		return map[string]any{"id": "msg_" + id, "role": "assistant", "model": "claude-sonnet-4-5", "content": []any{
			map[string]any{"type": "tool_use", "id": "toolu_" + id, "name": "Bash", "input": map[string]any{"command": cmd}}}}
	}
	t0 := now.Add(-20 * time.Hour)
	recs := []map[string]any{rec("user", t0, map[string]any{"role": "user", "content": "go"})}
	for i := 0; i < n; i++ {
		at := t0.Add(time.Duration(i+1) * 3 * time.Minute)
		recs = append(recs, rec("assistant", at, bash(fmt.Sprint("s", i), "codex exec x")))
		id := fmt.Sprintf("00000000-0000-4000-8000-%012d", i)
		c := at.Add(2 * time.Second)
		writeJSONL(t, filepath.Join(home, ".codex", "sessions", "2026", "01", "01", "rollout-2026-01-01T00-00-00-"+id+".jsonl"), c,
			map[string]any{"timestamp": iso(c), "type": "session_meta", "payload": map[string]any{"id": id, "cwd": cwd, "timestamp": iso(c)}})
	}
	writeJSONL(t, claude("late-child"), now.Add(-10*time.Minute), rec("user", now.Add(-60*time.Minute), map[string]any{"role": "user", "content": "hi"}))
	recs = append(recs, rec("assistant", now.Add(-60*time.Minute-time.Second), bash("last", "claude -p hi")))
	writeJSONL(t, claude("spawner"), now.Add(-20*time.Minute), recs...)

	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	adopted, orphans := 0, 0
	for _, x := range getJSON(t, a.Port(), "/api/snapshot")["sessions"].([]any) {
		s := x.(map[string]any)
		switch {
		case s["id"] == "spawner":
		case s["parentId"] == "spawner":
			adopted++
		default:
			orphans++
		}
	}
	if adopted != n+1 || orphans != 0 {
		t.Errorf("adopted %d of %d, %d without a parent", adopted, n+1, orphans)
	}
	found := false
	for _, f := range getJSON(t, a.Port(), "/api/replay")["frames"].([]any) {
		for _, e := range f.(map[string]any)["edges"].([]any) {
			m := e.(map[string]any)
			found = found || m["from"] == "spawner" && m["to"] == "late-child"
		}
	}
	if !found {
		t.Error("no replay edge spawner -> late-child")
	}
}
