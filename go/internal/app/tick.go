package app

import (
	"math"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/notifier"
)

// loop runs fn each d until stop is closed. A panic in fn does not end it.
func (a *App) loop(stop <-chan struct{}, d time.Duration, fn func()) {
	t := time.NewTicker(d)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			func() {
				defer a.guard("a timer")
				fn()
			}()
		}
	}
}

// every runs fn each d until Close, which waits for a running one.
func (a *App) every(d time.Duration, fn func()) {
	a.timersDone.Add(1)
	go func() {
		defer a.timersDone.Done()
		a.loop(a.stopTimers, d, fn)
	}()
}

// ifOpen runs fn, unless the app is closed. Takes a.mu.
func (a *App) ifOpen(fn func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.closed {
		fn()
	}
}

func (a *App) startTimers() {
	a.every(time.Second, func() { a.ifOpen(func() { a.tickOnce(false, 0) }) })
	a.every(5*time.Second, a.slowTick)
	if a.history != nil {
		a.every(10*time.Minute, func() { a.ifOpen(a.saveHistory) })
	}
}

func (a *App) tickOnce(silent bool, offsetMs float64) {
	trs := a.store.Tick(jsx.NowMs()+offsetMs, a.src.hints())
	var finished, seed []notifier.Transition
	for _, t := range trs {
		a.dirty[t.ID] = struct{}{}
		nt := notifier.Transition{ID: t.ID, From: t.From, To: t.To, Kind: t.Kind, Tool: t.Tool, IsRoot: t.IsRoot,
			LastActivityAt: t.LastActivityAt, MidTurn: t.MidTurn, Ts: math.NaN()}
		if t.To == "finished" || t.To == "attention" {
			nt.Label = a.label(t.ID)
			seed = append(seed, nt)
			if t.To == "attention" || t.From != "idle" {
				finished = append(finished, nt)
			}
		}
	}
	in := finished
	if silent {
		in = seed
	}
	for _, n := range a.notifier.Observe(in) {
		a.emit("notify", n)
	}
	if a.ready {
		a.try("waiting", func() { a.wait.Observe(a.store.List(), jsx.NowMs()) })
	}
	a.flushDirty()
}

// slowTick sends statistics, health and limits when they have changed, and feeds what watches them. Every 5 s.
// Takes a.mu.
func (a *App) slowTick() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return
	}
	// The 2 s memo starts again here: a request may have filled it before the latest usage, and sending that one would
	// leave the clients behind until the next change (R100-C1).
	a.statsMemoAt = jsx.NowMs()
	a.statsMemo = a.stats.Compute(a.statsMemoAt)
	sv := a.statsMemo
	if s := jsonStr(sv); s != a.lastStats {
		a.lastStats = s
		a.emit("stats", a.statsPayload())
	}
	h := a.healthView()
	probe := make(map[string]any, len(h))
	for k, v := range h {
		probe[k] = v
	}
	probe["uptimeMs"], probe["serverTime"] = 0, 0
	if s := jsonStr(probe); s != a.lastHealth {
		a.lastHealth = s
		a.emit("health", h)
	}
	at := jsx.NowMs()
	a.feed.Observe(a.store.List(), at)
	if r, ok := sv["records"].(map[string]any); ok {
		a.feed.ObserveRecords(r, at)
	}
	l := a.limitsView()
	if a.limitsChanged(l) {
		a.emit("limits", l)
	}
	a.limits.alerts.Observe(l)
	a.try("budget", func() { a.budgetAl.Observe(a.budgetNow(), jsx.NowMs()) })
	a.refreshInsightFlags()
}
