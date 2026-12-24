package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
)

// R99-D2: the program without its web and pricing folders must say so instead of serving empty pages and no prices.
func TestStartNeedsItsFiles(t *testing.T) {
	a, err := Start(Options{Home: t.TempDir(), Demo: true, NoNetwork: true}) // neither the test binary nor this folder has them
	if err == nil {
		a.Close()
		t.Fatal("started without web/ and pricing/")
	}
}

// R99-D5: a quiet time of 0 is a value (`--idle-ms 0`), not a request for the default.
func TestZeroQuietTimes(t *testing.T) {
	zero := 0.0
	a, err := Start(Options{Home: t.TempDir(), RepoRoot: repoRoot(t), NoNetwork: true, Adapters: []adapters.Adapter{}, IdleMs: &zero, FinishMs: &zero})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	ts := jsx.NowMs() - 100
	a.ingestLocked([]event.Event{
		{Key: "s:s", Harness: "claude", SessionID: "s", Ts: ts, Type: "session", Cwd: "/w/demo"},
		{Key: "s:u", Harness: "claude", SessionID: "s", Ts: ts, Type: "usage", Model: "demo", Tokens: &event.Tokens{In: 1}}})
	a.mu.Lock()
	defer a.mu.Unlock()
	a.tickOnce(false, 0)
	if s := a.store.Get("s"); s.Status == "running" {
		t.Fatalf("status = %q", s.Status)
	}
}

// R99-D6: a source checkout compares its own version, as in package.json, with the latest release.
func TestUpdateCheckUsesTheCheckoutVersion(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(repoRoot(t), "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	var pkg struct{ Version string }
	if err := json.Unmarshal(b, &pkg); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KULIS_LIVE_LIMITS", "0")
	t.Setenv("KULIS_RELEASES_URL", "https://api.github.com/repos/demo/demo/releases/latest")
	a, err := Start(Options{Home: t.TempDir(), RepoRoot: repoRoot(t), NetDoer: offline{}, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if got := a.updateHealth().(map[string]any)["current"]; got != pkg.Version {
		t.Fatalf("current = %v, want %s", got, pkg.Version)
	}
	if got := getJSON(t, a.Port(), "/api/health")["version"]; got != pkg.Version {
		t.Fatalf("health names version %v, want %s", got, pkg.Version)
	}
}
