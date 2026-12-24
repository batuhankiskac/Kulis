package app

import (
	"net/url"
	"sync"
	"time"

	"kulis/internal/jsx"
)

func (a *App) healthView() map[string]any {
	ads, progress := a.src.health()
	hist := map[string]any{"state": "off"}
	if a.history != nil {
		hist = a.history.Status()
	}
	t := jsx.NowMs()
	view := map[string]any{
		"adapters": ads, "progress": progress, "ready": a.ready, "demo": a.o.Demo, "version": a.version,
		"history":        hist,
		"live":           a.liveHealth(),
		"network":        a.networkHealth(),
		"update":         a.updateHealth(),
		"claudeAuth":     a.claudeAuthHealth(),
		"providerHealth": a.stats.ProviderHealth("d7", t),
		"uptimeMs":       t - a.started, "showPaths": a.o.ShowPaths, "serverTime": t,
		"hidden": a.hide.Health(),
	}
	if s := a.setup.forHealth(); s != nil {
		view["setup"] = s
	}
	return view
}

// sendHealth takes a.mu.
func (a *App) sendHealth() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.emit("health", a.healthView())
}

// ---- setup ------------------------------------------------------------------------------------------------------

// setupWait bounds how long a request waits for a running setup read.
const setupWait = 2 * time.Second

// setupCell keeps the setup rows that were read last, under its own lock. A read runs on its own goroutine, one at a
// time: a PATH folder on a dead network share blocks it for minutes, and the callers (some hold a.mu) then go on with
// the last known rows.
type setupCell struct {
	read  func() map[string]any // nil when it failed: the rows stay
	mu    sync.Mutex
	rows  map[string]any
	at    time.Time
	run   chan struct{} // open while a read runs; nil = none
	start time.Time
}

// last is what is known now, nil before the first read is through.
func (c *setupCell) last() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rows
}

// fresh returns the rows, read again when older than maxAge (nil: nothing read yet). It waits only until the read is
// `wait` old.
func (c *setupCell) fresh(maxAge, wait time.Duration) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.rows != nil && time.Since(c.at) <= maxAge {
		return c.rows
	}
	if c.run == nil {
		ch := make(chan struct{})
		c.run, c.start = ch, time.Now()
		go func() {
			defer close(ch)
			rows := c.read()
			c.mu.Lock()
			defer c.mu.Unlock()
			if rows != nil {
				c.rows = rows
			}
			c.at, c.run = time.Now(), nil
		}()
	}
	if left := wait - time.Since(c.start); left > 0 {
		ch := c.run
		c.mu.Unlock()
		t := time.NewTimer(left)
		select {
		case <-ch:
		case <-t.C:
		}
		t.Stop()
		c.mu.Lock()
	}
	return c.rows
}

// forHealth is fresh for the health view, which is built under a.mu: it takes the last known rows (the next health push
// has the new ones) and waits, shortly, only when there are none yet.
func (c *setupCell) forHealth() map[string]any {
	wait := time.Duration(0)
	if c.last() == nil {
		wait = 100 * time.Millisecond
	}
	return c.fresh(15*time.Second, wait)
}

// setupView is the setup status without a read of its own (its route has just asked for one).
func (a *App) setupView(url.Values) any {
	if rows := a.setup.last(); rows != nil {
		return rows
	}
	return map[string]any{"rows": []any{}}
}
