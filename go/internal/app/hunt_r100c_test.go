package app

import (
	"fmt"
	"net/http"
	"sync"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/server"
)

// Regression tests for bug-hunt round 100, correctness over time (see .bughunt/ledger.md).

// R100-C1: the statistics sent after a change must hold that change, also when a request computed them just before it.
func TestStatsEventHoldsTheChange(t *testing.T) {
	a := startHidden(t, `{}`)
	var mu sync.Mutex
	var last any
	off := a.bus.Subscribe(func(typ string, payload any) {
		if typ == "stats" {
			mu.Lock()
			last = payload
			mu.Unlock()
		}
	})
	defer off()
	calls := func(v any) any {
		return v.(map[string]any)["windows"].(map[string]any)["today"].(map[string]any)["calls"]
	}
	for i := 1; i <= 3; i++ {
		getJSON(t, a.Port(), "/api/summary") // what the menu bar asks for every few seconds
		a.ingestLocked([]event.Event{{Key: fmt.Sprint("u", i), Harness: "claude", SessionID: "s", Ts: jsx.NowMs(), Type: "usage",
			Model: "claude-opus-4-5", Tokens: &event.Tokens{In: 10, Out: 5}}})
		a.slowTick()
		mu.Lock()
		if last == nil || fmt.Sprint(calls(last)) != fmt.Sprint(i) {
			t.Errorf("clients were sent %v calls after %d", calls(last), i)
		}
		mu.Unlock()
		if v := calls(getJSON(t, a.Port(), "/api/stats")); fmt.Sprint(v) != fmt.Sprint(i) {
			t.Errorf("/api/stats has %v calls after %d", v, i)
		}
	}
}

// R100-C2: usage belongs to the branch and folder the session was in at the time. A start reads the whole transcript as one
// batch and must give the same split as reading it line by line.
func TestUsageKeepsItsBranchAndFolder(t *testing.T) {
	now := jsx.NowMs()
	var evs []event.Event
	for i, w := range [][2]string{{"one", "feature-a"}, {"one", "feature-a"}, {"one", "main"}, {"two", "main"}} {
		if i != 1 {
			evs = append(evs, event.Event{Key: "s:session", Harness: "claude", SessionID: "s", Ts: now - 9000, Type: "session", Cwd: "/w/" + w[0], Branch: w[1]})
		}
		evs = append(evs, event.Event{Key: fmt.Sprint("u", i), Harness: "claude", SessionID: "s", Ts: now - 8000 + float64(i), Type: "usage",
			Model: "claude-opus-4-5", Tokens: &event.Tokens{In: 1000}})
	}
	split := func(a *App) map[string]string {
		out := map[string]string{}
		for _, p := range getJSON(t, a.Port(), "/api/projects?range=7d")["projects"].([]any) {
			pm := p.(map[string]any)
			for _, b := range pm["branches"].([]any) {
				bm := b.(map[string]any)
				out[fmt.Sprint(pm["name"], " ", bm["branch"])] = fmt.Sprint(bm["tokens"])
			}
		}
		return out
	}
	want := fmt.Sprint(map[string]string{"one feature-a": "2000", "one main": "1000", "two main": "1000"})
	whole, lines := startHidden(t, `{}`), startHidden(t, `{}`)
	whole.ingestLocked(evs)
	for i := range evs {
		lines.ingestLocked(evs[i : i+1])
	}
	if got := fmt.Sprint(split(lines)); got != want {
		t.Errorf("line by line: %s, want %s", got, want)
	}
	if got := fmt.Sprint(split(whole)); got != want {
		t.Errorf("in one batch: %s, want %s", got, want)
	}
}

// R100-C3: a price list that arrives after the first scan must price all the usage that waited for it.
func TestLatePriceReachesAllUsage(t *testing.T) {
	t.Setenv("KULIS_RELEASES_URL", "")
	t.Setenv("KULIS_LIVE_LIMITS", "0")
	up := make(chan struct{})
	fake := &fakeNet{answer: func(r *http.Request, _ string) (int, http.Header, string) {
		<-up
		if r.URL.Host == "openrouter.ai" {
			return 200, nil, `{"data":[{"id":"acme/zz-model","pricing":{"prompt":"0.001","completion":"0.001"}}]}`
		}
		return 500, nil, ""
	}}
	a, err := Start(Options{Home: t.TempDir(), RepoRoot: repoRoot(t), NetDoer: fake, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	now := jsx.NowMs()
	const n = 5000
	var evs []event.Event
	for i := 0; i < n; i++ {
		for _, out := range []int64{0, 1} { // each call is written twice, the second time with its final count
			evs = append(evs, event.Event{Key: fmt.Sprint("u", i), Harness: "claude", SessionID: fmt.Sprint("s", i%50), Ts: now - float64(i)*1000,
				Type: "usage", Model: "zz-model", Provider: "acme", Tokens: &event.Tokens{In: 1000, Out: out}})
		}
	}
	a.ingestLocked(evs)
	// A call whose last version names a model with a known price stays as it is.
	known := evs[1]
	known.Model, known.Provider, known.Tokens = "claude-opus-4-5", "anthropic", &event.Tokens{In: 1_000_000}
	a.ingestLocked([]event.Event{known})
	a.mu.Lock()
	want := costOfCall(a, "s0", "u0")
	a.mu.Unlock()
	close(up)
	a.netTickForTest()
	a.mu.Lock()
	defer a.mu.Unlock()
	if left := a.pricer.UnpricedModels(); len(left) != 0 {
		t.Errorf("still without a price: %v", left)
	}
	if got := costOfCall(a, "s0", "u0"); got != want || want == 0 {
		t.Errorf("a call with a known price changed: %v, want %v", got, want)
	}
}

// costOfCall is the price one listed call of a session has now (0 = none).
func costOfCall(a *App, sid, key string) float64 {
	for _, r := range a.usage.List(sid) {
		if r.Key == key && r.ApiEquivalentUsd != nil {
			return *r.ApiEquivalentUsd
		}
	}
	return 0
}

func (a *App) netTickForTest() {
	a.lw.netBusy.Lock() // the poll of the start is over
	a.lw.netBusy.Unlock()
	a.networkTick()
}

// R100-C4: the waste report must use a call's final tokens, model and price, not those of its first version.
func TestWasteUsesTheFinalCall(t *testing.T) {
	a := startHidden(t, `{}`)
	code := 500
	call := func(model string, out int64) event.Event {
		return event.Event{Key: "u1", Harness: "claude", SessionID: "s", Ts: jsx.NowMs() - 1000, Type: "usage", Model: model,
			ErrorStatus: &code, Tokens: &event.Tokens{In: 1000, Out: out}}
	}
	a.ingestLocked([]event.Event{call("", 1)})
	a.ingestLocked([]event.Event{call("claude-opus-4-5", 1000)})
	w := getJSON(t, a.Port(), "/api/waste")
	row := w["rows"].(map[string]any)["byModel"].([]any)[0].(map[string]any)
	if row["name"] != "claude-opus-4-5" || fmt.Sprint(row["failedTokens"]) != "2000" || row["failedApiUsd"] == nil {
		t.Errorf("waste row: %v", row)
	}
	a.mu.Lock()
	a.dropSession("s")
	a.mu.Unlock()
	a.ingestLocked([]event.Event{call("claude-opus-4-5", 1000)}) // read again: no panic, not counted from the old place
	getJSON(t, a.Port(), "/api/waste")
}

// R100-C5: only calls made while a session was stuck count as such, also when a start reads the transcript as one batch.
func TestStuckCallsAfterAStart(t *testing.T) {
	now := jsx.NowMs()
	var evs []event.Event
	add := func(typ, name string, i int, ts float64) {
		ev := event.Event{Key: fmt.Sprint(typ, name, i), Harness: "claude", SessionID: "s", Ts: ts, Type: typ}
		if typ == "usage" {
			ev.Model, ev.Tokens = "claude-opus-4-5", &event.Tokens{In: 1000}
		} else {
			ev.Tool = &event.Tool{Name: "Bash", Sig: "sig-" + name}
			if name == "x" {
				ev.Tool.Sig = fmt.Sprint("sig-", i)
			}
		}
		evs = append(evs, ev)
	}
	for i := 0; i < 40; i++ {
		name := "x" // different calls, then the same one again and again
		if i >= 30 {
			name = "same"
		}
		add("tool", name, i, now-60_000+float64(i)*1000)
		add("usage", name, i, now-60_000+float64(i)*1000+500)
	}
	stuckCalls := func(a *App) string {
		w := getJSON(t, a.Port(), "/api/waste")["windows"].(map[string]any)["d7"].(map[string]any)
		return fmt.Sprint(w["stuckCalls"])
	}
	whole, lines := startHidden(t, `{}`), startHidden(t, `{}`)
	whole.ingestLocked(evs)
	for i := range evs {
		lines.ingestLocked(evs[i : i+1])
	}
	if w, l := stuckCalls(whole), stuckCalls(lines); w != l || l == "0" {
		t.Errorf("%s stuck calls in one batch, %s line by line", w, l)
	}
}

// R100-C6: a child session without a model shows the one of its parent, so clients need it again when that changes.
func TestChildIsSentWhenItsParentGetsAModel(t *testing.T) {
	a := startHidden(t, `{}`)
	now := jsx.NowMs()
	a.ingestLocked([]event.Event{
		{Key: "p:session", Harness: "vibe", SessionID: "p", Ts: now - 5000, Type: "session"},
		{Key: "c:session", Harness: "vibe", SessionID: "c", ParentSessionID: "p", Ts: now - 4000, Type: "session"},
	})
	a.mu.Lock()
	a.flushDirty()
	a.mu.Unlock()
	var mu sync.Mutex
	sent := map[string]any{}
	defer a.bus.Subscribe(func(typ string, payload any) {
		if p, ok := payload.(server.Patch); ok {
			mu.Lock()
			for _, s := range p.Sessions {
				sent[fmt.Sprint(s["id"])] = s["model"]
			}
			mu.Unlock()
		}
	})()
	a.ingestLocked([]event.Event{{Key: "u", Harness: "vibe", SessionID: "p", Ts: now - 1000, Type: "usage", Model: "devstral", Tokens: &event.Tokens{In: 1}}})
	a.mu.Lock()
	a.flushDirty()
	a.mu.Unlock()
	mu.Lock()
	defer mu.Unlock()
	if sent["p"] != "devstral" || sent["c"] != "devstral" {
		t.Errorf("models sent: %v", sent)
	}
}
