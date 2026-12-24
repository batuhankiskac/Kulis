package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// R100-D2: agents record the folder as the system names it, so a hidden path written through a link has to hide it, and
// the other way round. The disk behind the link may be away.
func TestHiddenPathBehindALink(t *testing.T) {
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	disk := filepath.Join(w, "disk")
	for _, d := range []string{filepath.Join(disk, "alpha", "src"), filepath.Join(disk, "secretproj"), filepath.Join(disk, "beta")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range map[string]string{"dev": disk, "short": filepath.Join(disk, "secretproj"), "away": filepath.Join(w, "gone")} {
		if err := os.Symlink(target, filepath.Join(w, name)); err != nil {
			t.Skip("no symlinks here")
		}
	}
	cfg, _ := json.Marshal(map[string]any{"projects": []string{"secretproj"},
		"paths": []string{filepath.Join(w, "dev", "alpha"), filepath.Join(w, "away", "gamma"), filepath.Join(disk, "beta")}})
	a := startHidden(t, string(cfg))
	now := jsx.NowMs()
	ev := func(id string, cwd ...string) event.Event {
		return event.Event{Key: id, Harness: "claude", SessionID: id, Ts: now, Type: "message", Role: "user", Text: "zzmarker", Cwd: filepath.Join(append([]string{w}, cwd...)...)}
	}
	a.ingestLocked([]event.Event{
		ev("hid-target", "disk", "alpha", "src"),
		ev("hid-link", "dev", "alpha"),
		ev("hid-away", "gone", "gamma", "src"),
		ev("hid-through-link", "dev", "beta"),
		ev("hid-name", "short"),
		ev("vis-1", "disk", "alphabet"), ev("vis-2", "dev"), ev("vis-3", "gone", "delta"),
	})
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, id := range []string{"hid-target", "hid-link", "hid-away", "hid-through-link", "hid-name"} {
		if a.store.Get(id) != nil {
			t.Errorf("%s is shown", id)
		}
	}
	for _, id := range []string{"vis-1", "vis-2", "vis-3"} {
		if a.store.Get(id) == nil {
			t.Errorf("%s is not shown", id)
		}
	}
}
