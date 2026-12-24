package app

import (
	"fmt"
	"net/http"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
)

// Regression tests for bug-hunt round 101, state over time (see .bughunt/ledger.md).

// R101-B1: a start sees only the last version of a call, a running server all of them. The waste report must be the same:
// the time and the outcome of the last version count.
func TestWasteUsesTheOutcomeOfTheFinalCall(t *testing.T) {
	now := jsx.NowMs()
	usage := func(key string, ts float64, stop string) event.Event {
		return event.Event{Key: key, Harness: "opencode", SessionID: "s", Ts: ts, Type: "usage", Model: "claude-opus-4-5",
			StopReason: stop, Tokens: &event.Tokens{In: 1000, Out: 10}}
	}
	evs := []event.Event{
		usage("u1", now-3*86_400_000, ""), usage("u1", now-20_000, "error"), // begun three days ago, failed just now
		usage("u2", now-10_000, "stop"), // so this is a retry
	}
	for i := 0; i < 4; i++ { // the session gets stuck while the last call is still being answered
		evs = append(evs, event.Event{Key: fmt.Sprint("t", i), Harness: "opencode", SessionID: "s", Ts: now - 9000 + float64(i), Type: "tool",
			Tool: &event.Tool{Name: "Bash", Sig: "same"}})
	}
	evs = append(evs, usage("u3", now-8000, ""))
	for i := 4; i < 12; i++ {
		evs = append(evs, event.Event{Key: fmt.Sprint("t", i), Harness: "opencode", SessionID: "s", Ts: now - 7000 + float64(i), Type: "tool",
			Tool: &event.Tool{Name: "Bash", Sig: "same"}})
	}
	evs = append(evs, usage("u3", now-6000, "stop"))
	row := func(a *App) string {
		w := getJSON(t, a.Port(), "/api/waste")["windows"].(map[string]any)["today"].(map[string]any)
		return fmt.Sprint(w["failedCalls"], " failed ", w["retryCalls"], " retried ", w["stuckCalls"], " stuck")
	}
	whole, lines := startHidden(t, `{}`), startHidden(t, `{}`)
	whole.ingestLocked(evs)
	for i := range evs {
		lines.ingestLocked(evs[i : i+1])
	}
	const want = "1 failed 1 retried 1 stuck"
	if got := row(whole); got != want {
		t.Errorf("in one batch: %s, want %s", got, want)
	}
	if got := row(lines); got != want {
		t.Errorf("line by line: %s, want %s", got, want)
	}
}

// R101-B2: usage before the first known branch belongs to the first one, not to the one the session ended on.
func TestUsageBeforeTheFirstBranch(t *testing.T) {
	a := startHidden(t, `{}`)
	now := jsx.NowMs()
	session := func(branch string) event.Event {
		return event.Event{Key: "s:session", Harness: "claude", SessionID: "s", Ts: now - 9000, Type: "session", Cwd: "/w/one", Branch: branch}
	}
	usage := func(i int) event.Event {
		return event.Event{Key: fmt.Sprint("u", i), Harness: "claude", SessionID: "s", Ts: now - 8000 + float64(i), Type: "usage",
			Model: "claude-opus-4-5", Tokens: &event.Tokens{In: 1000}}
	}
	a.ingestLocked([]event.Event{session(""), usage(1), session("main"), usage(2), session("feature-a"), usage(3)})
	got := map[string]string{}
	for _, b := range getJSON(t, a.Port(), "/api/projects?range=7d")["projects"].([]any)[0].(map[string]any)["branches"].([]any) {
		bm := b.(map[string]any)
		got[fmt.Sprint(bm["branch"])] = fmt.Sprint(bm["tokens"])
	}
	if got["main"] != "2000" || got["feature-a"] != "1000" {
		t.Errorf("tokens by branch: %v", got)
	}
}

// R101-B3: calls that get their price late must not push the newest calls out of the session's capped list.
func TestLatePriceKeepsTheNewestCallsOfASession(t *testing.T) {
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
	const n = 600
	var evs []event.Event
	for i := 0; i < n; i++ { // the session changes to a model with a known price halfway
		ev := event.Event{Key: fmt.Sprint("u", i), Harness: "claude", SessionID: "s", Ts: now - float64(n-i)*1000, Type: "usage",
			Model: "zz-model", Provider: "acme", Tokens: &event.Tokens{In: 1000}}
		if i >= n/2 {
			ev.Model, ev.Provider = "claude-opus-4-5", "anthropic"
		}
		evs = append(evs, ev)
	}
	a.ingestLocked(evs)
	close(up)
	a.netTickForTest()
	a.mu.Lock()
	defer a.mu.Unlock()
	rows := a.usage.List("s")
	if first, last := rows[0].Key, rows[len(rows)-1].Key; first != fmt.Sprint("u", n-len(rows)) || last != fmt.Sprint("u", n-1) {
		t.Errorf("%d calls listed, %s to %s", len(rows), first, last)
	}
}
