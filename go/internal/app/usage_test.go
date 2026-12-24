package app

import (
	"testing"

	"kulis/internal/event"
	kextras "kulis/internal/extras"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
)

// A subagent's call that has its model from the session that started it gets its late price like any other call.
func TestLatePriceReachesACallWithTheModelOfItsParent(t *testing.T) {
	a := startHidden(t, `{}`)
	now := jsx.NowMs()
	list := map[string]any{"data": []any{map[string]any{"id": "acme/zz-model", "pricing": map[string]any{"prompt": "0.001", "completion": "0.001"}}}}
	a.mu.Lock()
	a.lw.openrouter = kextras.NewOpenRouterPrices(func(string, knet.Options) knet.Result {
		return knet.Result{OK: true, Status: 200, JSON: list}
	}, jsx.NowMs, nil)
	a.mu.Unlock()
	usage := func(sid, model string) event.Event {
		return event.Event{Key: sid + ":u", Harness: "omp", SessionID: sid, Ts: now - 1000, Type: "usage", Model: model, Provider: "acme", Tokens: &event.Tokens{In: 1000}}
	}
	a.ingestLocked([]event.Event{
		{Key: "c:s", Harness: "omp", SessionID: "child", ParentSessionID: "parent", Ts: now - 2000, Type: "session"}, usage("child", "")})
	a.ingestLocked([]event.Event{usage("parent", "zz-model")}) // now the model of the child is known, but no price
	basis := func() any { a.mu.Lock(); defer a.mu.Unlock(); return a.costs.View("child")["basis"] }
	if b := basis(); b != "unpriced" {
		t.Fatalf("basis before the prices are there: %v", b)
	}
	a.lw.openrouter.Refresh()
	a.repriceUnpriced()
	if b := basis(); b != "notional" && b != "billed" {
		t.Errorf("basis with the prices: %v", b)
	}
}
