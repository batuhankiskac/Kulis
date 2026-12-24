package costs

import (
	"fmt"
	"math"
	"testing"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

func usd(v float64) *float64 { return jsx.Ptr(v) }

func newLedger() (*Ledger, *[]string) {
	calls, gone := map[string]bool{"a": true, "b": true, "c": true}, &[]string{}
	return New(func(match func(string) bool) {
		for k := range calls {
			if match(k) {
				*gone = append(*gone, k)
			}
		}
	}), gone
}

func TestACallCountsOnce(t *testing.T) {
	l, _ := newLedger()
	l.Apply("a", "s", Price{Basis: "unpriced"})
	if v := l.View("s"); v["basis"] != "unpriced" || v["partial"] != false || l.Spent("s") != nil {
		t.Errorf("unpriced: %v", v)
	}
	l.Apply("b", "s", Price{Api: usd(2), Basis: "notional", CacheSaved: usd(0.5)})
	if v := l.View("s"); v["apiEquivalentUsd"] != 2.0 || v["billedUsd"] != nil || v["basis"] != "notional" || v["partial"] != true {
		t.Errorf("partly priced: %v", v)
	}
	l.Apply("a", "s", Price{Api: usd(1), Billed: usd(0), Basis: "billed"})
	l.Apply("b", "s", Price{Api: usd(3), Basis: "notional"})
	if v := l.View("s"); v["apiEquivalentUsd"] != 4.0 || v["billedUsd"] != 0.0 || v["basis"] != "billed" || v["partial"] != false {
		t.Errorf("priced again: %v", v)
	}
	if l.CacheSaved("s") != nil {
		t.Error("the savings of the replaced version are left")
	}
	l.Apply("b", "other", Price{Api: usd(3), Basis: "notional"}) // the call belongs to another session after all
	if a, b := *l.Spent("s"), *l.Spent("other"); a != 1 || b != 3 {
		t.Errorf("moved call: %v and %v", a, b)
	}
	l.Apply("c", "s", Price{Api: usd(math.NaN()), Basis: "notional"})
	if api, billed := l.Totals(); api != 4 || billed != 0 {
		t.Errorf("totals %v, %v", api, billed)
	}
}

func TestAForgottenSessionStaysAway(t *testing.T) {
	l, gone := newLedger()
	l.Apply("a", "s", Price{Api: usd(5), Basis: "notional"})
	l.Wait(NoPrice, event.Event{Key: "a", SessionID: "s"})
	l.Apply("b", "t", Price{Api: usd(1), Basis: "notional"})
	l.ForgetSession("unknown")
	l.ForgetSession("s")
	if l.Has("s") || l.Len(NoPrice) != 0 || fmt.Sprint(*gone) != "[a]" {
		t.Errorf("left: %v, waiting %d, told %v", l.View("s"), l.Len(NoPrice), *gone)
	}
	l.Apply("a", "t", Price{Api: usd(5), Basis: "notional"}) // the usage key is free again
	if l.Has("s") {
		t.Errorf("the forgotten session is back: %v", l.View("s"))
	}
	if api, _ := l.Totals(); api != 6 {
		t.Errorf("total %v, want 6", api)
	}
}

func TestPendingKeepsTheLastVersion(t *testing.T) {
	var p Pending
	ev := func(key string, ts float64, model string) event.Event {
		return event.Event{Key: key, SessionID: "s", Ts: ts, Model: model}
	}
	p.Wait(NoModel, ev("k", 1, ""))
	p.Wait(NoModel, ev("j", 0, ""))
	p.Wait(NoModel, ev("k", 2, ""))
	if l := p.List(NoModel); len(l) != 2 || l[0].Key != "k" || l[0].Ts != 2 {
		t.Errorf("waiting for a model: %v", l)
	}
	p.Wait(NoPrice, ev("k", 2, "m"))
	p.Wait(NoPrice, ev("n", math.NaN(), "m"))
	p.Wait(NoPrice, ev("i", 1, "m"))
	if l := p.List(NoPrice); p.Len(NoModel) != 1 || len(l) != 3 || l[0].Key != "n" || l[1].Key != "i" || l[2].Key != "k" {
		t.Errorf("waiting for a price: %v", l)
	}
	p.Done("k")
	if p.Len(NoPrice) != 2 {
		t.Error("a finished call still waits")
	}
	for i := range maxNoPrice {
		p.Wait(NoPrice, ev(fmt.Sprint("x", i), float64(i+10), "m"))
	}
	if n, first := p.Len(NoPrice), p.List(NoPrice)[0]; n > maxNoPrice || first.Ts < 100 {
		t.Errorf("%d calls wait, the oldest from %v", n, first.Ts)
	}
	for i := range maxNoModel + 5 {
		p.Wait(NoModel, ev(fmt.Sprint("y", i), 1, ""))
	}
	if n := p.Len(NoModel); n != maxNoModel {
		t.Errorf("%d calls wait for a model", n)
	}
}
