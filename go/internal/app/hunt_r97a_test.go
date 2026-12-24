package app

import (
	"errors"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	kextras "kulis/internal/extras"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
)

// R97-A2: a session that turns out to be hidden while adoption passes are deferred still takes its adopted children along.
func TestLateHiddenSpawnerTakesDeferredChildren(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	a.mu.Lock()
	a.store.HoldSpawnCap(true)
	a.mu.Unlock()
	const n = 400
	var evs []event.Event
	for i := 0; i < n; i++ {
		evs = append(evs, event.Event{Key: fmt.Sprint("t", i), Harness: "claude", SessionID: "spawner", Ts: now - 86_400_000 + float64(i)*150_000,
			Type: "spawn", Spawn: &event.Spawn{Harness: "codex"}})
	}
	a.ingestLocked(evs)
	for i := 0; i < n; i++ {
		a.ingestLocked([]event.Event{{Key: fmt.Sprint("c", i), Harness: "codex", SessionID: fmt.Sprint("child-", i), Ts: evs[i].Ts + 1000, Type: "session"}})
	}
	a.ingestLocked([]event.Event{{Key: "h", Harness: "claude", SessionID: "spawner", Ts: now, Type: "message", Role: "user", Cwd: "/w/secretproj"}})
	a.mu.Lock()
	defer a.mu.Unlock()
	a.store.HoldSpawnCap(false)
	if l := a.store.List(); len(l) != 0 {
		t.Fatalf("%d sessions are still shown, first %s", len(l), l[0].ID)
	}
}

// R97-A3: usage kept for a later price must go with its session: pricing it after the purge brought the hidden
// session's tokens and cost back into the statistics.
func TestRepriceSkipsForgottenSession(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	usage := func(sid string, ts float64) event.Event {
		return event.Event{Key: sid + ":u", Harness: "claude", SessionID: sid, Ts: ts, Type: "usage", Model: "zz-new-model", Provider: "zz", Tokens: &event.Tokens{In: 1000, Out: 500}}
	}
	a.mu.Lock()
	a.lw.openrouter = kextras.NewOpenRouterPrices(func(string, knet.Options) knet.Result { return knet.Result{Kind: "network"} }, jsx.NowMs, nil)
	a.mu.Unlock()
	a.ingestLocked([]event.Event{usage("late", now-5000), usage("open", now-5000)})
	a.ingestLocked([]event.Event{{Key: "h", Harness: "claude", SessionID: "late", Ts: now - 4000, Type: "message", Role: "user", Cwd: "/w/secretproj"}})
	a.mu.Lock()
	a.lw.openrouter = kextras.NewOpenRouterPrices(nil, jsx.NowMs, map[string]any{"fetchedAt": now, "prices": map[string]any{
		"zz/zz-new-model": map[string]any{"inPerM": 1.0, "outPerM": 2.0}}})
	if a.lw.openrouter.Lookup("zz-new-model", "zz") == nil {
		t.Fatal("test setup: no fallback price")
	}
	a.mu.Unlock()
	a.repriceUnpriced()
	a.mu.Lock()
	defer a.mu.Unlock()
	if c := a.costView("open"); c["basis"] == "unpriced" {
		t.Fatalf("the visible session was not priced: %v", c)
	}
	if a.costBySession["late"] != nil || len(a.usage.List("late")) != 0 {
		t.Error("the hidden session has cost and usage again")
	}
	tok := a.statsNow()["windows"].(map[string]any)["d30"].(map[string]any)["tokens"].(map[string]any)
	if fnum(tok["total"]) != 1500 {
		t.Errorf("tokens in the statistics: %v, want 1500 (the visible session only)", tok["total"])
	}
}

// labelAdapter runs a hook whenever the health view is built.
type labelAdapter struct {
	adapters.Adapter
	hook func()
}

func (l *labelAdapter) ID() string                                                       { return "claude" }
func (l *labelAdapter) Label() string                                                    { l.hook(); return "x" }
func (l *labelAdapter) Color() string                                                    { return "" }
func (l *labelAdapter) Confidence() string                                               { return "" }
func (l *labelAdapter) Roots(harness.Env) []string                                       { return nil }
func (l *labelAdapter) Detect(harness.Env) adapters.Detect                               { return adapters.Detect{State: "ok"} }
func (l *labelAdapter) Discover(harness.Env, adapters.DiscoverOpts) []adapters.SourceRef { return nil }

type offline struct{}

func (offline) Do(*http.Request) (*http.Response, error) { return nil, errors.New("offline") }

// R97-A4: a quit while Start still runs exits at once, without Close and so without waiting for a token refresh. The
// network must therefore not be used before Start is through.
func TestNoNetworkBeforeStartIsDone(t *testing.T) {
	t.Setenv("KULIS_LIVE_LIMITS", "0") // on macOS the Keychain would be asked for the login of whoever runs the test
	early := false
	ad := &labelAdapter{hook: func() {
		buf := make([]byte, 1<<20)
		early = early || strings.Contains(string(buf[:runtime.Stack(buf, true)]), "networkTick")
	}}
	a, err := Start(Options{Home: t.TempDir(), RepoRoot: repoRoot(t), NetDoer: offline{}, Adapters: []adapters.Adapter{ad}})
	if err != nil {
		t.Fatal(err)
	}
	a.mu.Lock() // the hook also runs from the timers
	defer func() { a.mu.Unlock(); a.Close() }()
	if early {
		t.Error("the network poll was started while Start was still running")
	}
}
