package app

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); !ok(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("never: " + what)
		}
	}
}

// With hidePrivate, no list of edited files names a private note: not the drawer, the hot files, the conflicts of a
// session, those of the snapshot or the replay. Public notes are there as soon as the vault is read.
func TestPrivateNotesAreNamedNowhere(t *testing.T) {
	a := startHome(t, func(home string) {
		notes := filepath.Join(home, "notes")
		cfg, _ := json.Marshal(map[string]any{"path": notes, "hidePrivate": true})
		writeFileAt(t, filepath.Join(home, ".config", "kulis", "vault.json"), string(cfg), time.Now())
		writeFileAt(t, filepath.Join(notes, "Zztherapy.md"), "---\nprivate: true\n---\nx", time.Now())
		writeFileAt(t, filepath.Join(notes, "Zzopen.md"), "x", time.Now())
	})
	proj, notes := filepath.Join(a.o.Home, "proj"), filepath.Join(a.o.Home, "notes")
	now := jsx.NowMs()
	var evs []event.Event
	for _, sid := range []string{"s1", "s2"} {
		evs = append(evs, event.Event{Key: sid, Harness: "claude", SessionID: sid, Ts: now, Type: "session", Cwd: proj},
			event.Event{Key: sid + "t", Harness: "claude", SessionID: sid, Ts: now, Type: "tool", CallID: "c" + sid, Tool: &event.Tool{Name: "Edit",
				Files: []string{filepath.Join(notes, "Zztherapy.md"), filepath.Join(notes, "Zzopen.md"), filepath.Join(notes, "Zzunread.md"), filepath.Join(proj, "main.go")}}})
	}
	a.receive(evs)
	a.mu.Lock()
	key := a.projectOf("s1", a.store.Get("s1")).Key
	a.mu.Unlock()
	hot := "/api/hotspots?key=" + url.QueryEscape(key)
	check := func(open bool) {
		t.Helper()
		for _, p := range []string{"/api/snapshot", "/api/session?id=s1", hot, "/api/replay"} {
			b, _ := json.Marshal(getJSON(t, a.Port(), p))
			s := string(b)
			if strings.Contains(s, "Zztherapy") || strings.Contains(s, "Zzunread") {
				t.Errorf("%s names a private or unknown note", p)
			}
			if p == "/api/replay" { // keeps one path per pair and moment
				continue
			}
			if strings.Contains(s, "Zzopen.md") != open || !strings.Contains(s, "main.go") {
				t.Errorf("%s: public note named = %v, want %v: %s", p, !open, open, s)
			}
		}
	}
	sent := func() string { // the conflicts of s1 as the clients have them
		a.mu.Lock()
		defer a.mu.Unlock()
		return a.flagMemo["s1"]
	}
	eventually(t, "the public note is sent", func() bool { return strings.Contains(sent(), "Zzopen.md") })
	check(true)
	if n := getJSON(t, a.Port(), hot)["totalFiles"]; n != 4.0 {
		t.Errorf("totalFiles = %v, want all 4", n)
	}
	if err := os.WriteFile(filepath.Join(notes, "Zzopen.md"), []byte("---\nprivate: true\n---\nx"), 0o600); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the conflict on a note that became private is taken back", func() bool { s := sent(); return s != "" && !strings.Contains(s, "Zzopen.md") })
	check(false)
}
