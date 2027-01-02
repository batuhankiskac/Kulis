package app

import (
	"math"
	"path/filepath"
	"sort"

	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/history"
	"kulis/internal/jsx"
	"kulis/internal/limithistory"
	"kulis/internal/limits"
	"kulis/internal/planning"
)

const (
	spikeWindowMs   = 10 * 60_000
	medianMemoTTLMs = 30_000
)

type limitState struct {
	cfg     *limits.Config
	ledger  *limits.Limits // nil in demo: the limits are part of its scene
	history *limithistory.History
	alerts  *planning.LimitAlerts

	recentErrors map[string]map[string]float64 // provider -> key of the failed call -> its time
	medianAt     float64
	median       map[string]float64
	sent         string // the change key of the limits sent last
}

func (a *App) initLimits(saved history.State) {
	l := &limitState{recentErrors: map[string]map[string]float64{}, medianAt: math.Inf(-1)}
	a.limits = l
	l.cfg = limits.LoadConfig(limits.LoadOptions{BundledPath: filepath.Join(a.repo, "pricing", "limits.json"), OverridePath: a.src.userFile("limits.json")})
	l.history = limithistory.New(limithistory.Options{State: saved.Sections["limitSamples"]})
	l.alerts = planning.NewLimitAlerts(planning.AlertsOptions{
		Alert: a.alertNote, Now: jsx.NowMs, State: saved.Sections["alerts"],
	})
	if !a.o.Demo {
		l.ledger = limits.New(limits.Options{
			Now: jsx.NowMs, Config: l.cfg, State: saved.Sections["limits"],
			ReadClaudeAccount: limits.NewClaudeAccountReader(limits.AccountReaderOptions{Home: a.o.Home,
				Env: &harness.Env{Home: a.o.Home, Platform: jsx.Platform()}}),
		})
	}
}

// ForgetSession drops the median, which counts the cost of the session.
func (l *limitState) ForgetSession(string) { l.medianAt = math.Inf(-1) }

// noteUsageLimits feeds the limits ledger and the provider error-spike window for one priced usage event.
func (a *App) noteUsageLimits(ev event.Event, provider string, api *float64) {
	if l := a.limits.ledger; l != nil {
		usd := math.NaN()
		if api != nil {
			usd = *api
		}
		l.AddUsage(limits.Usage{Key: ev.Key, Ts: ev.Ts, Harness: ev.Harness, Provider: provider, APIEquivalentUsd: usd})
	}
	for _, xs := range a.limits.recentErrors {
		delete(xs, ev.Key) // a call is applied again when its model, price or provider becomes known
	}
	if ev.ErrorStatus != nil || ev.StopReason == "error" {
		a.noteError(ev.Key, provider, ev.Ts)
	}
}

func (a *App) observeLimitsEvent(ev event.Event) {
	if a.limits.ledger != nil {
		a.limits.ledger.Observe(ev)
	}
}

// maxRecentErrors bounds the failed calls that are kept per provider.
const maxRecentErrors = 200

func (a *App) noteError(key, provider string, ts float64) {
	if provider == "" || math.IsNaN(ts) || math.IsInf(ts, 0) {
		return
	}
	l := a.limits
	cut := jsx.NowMs() - spikeWindowMs
	if ts < cut {
		return // the first scan reads old sessions after the recent ones
	}
	xs := l.recentErrors[provider]
	if xs == nil {
		xs = map[string]float64{}
		l.recentErrors[provider] = xs
	}
	xs[key] = ts
	oldest := key
	for k, t := range xs {
		if t < cut {
			delete(xs, k)
		} else if t < xs[oldest] {
			oldest = k
		}
	}
	if len(xs) > maxRecentErrors {
		delete(xs, oldest)
	}
}

func (a *App) errorCount(provider string) float64 {
	cut := jsx.NowMs() - spikeWindowMs
	n := 0
	for _, t := range a.limits.recentErrors[provider] {
		if t >= cut {
			n++
		}
	}
	return float64(n)
}

// present reports whether a limit provider's harness is installed (opencode-go: there is a key for it).
func (a *App) present(harness string) bool {
	if harness == "opencode-go" {
		return a.net.opencodeGoKeySeen.Load()
	}
	for _, h := range a.registry.Health() {
		if h["id"] == harness && h["state"] != "absent" {
			return true
		}
	}
	return false
}

// medianSessions is the median API-equivalent cost of the last 20 priced sessions per limit provider (30 s memo).
func (a *App) medianSessions() map[string]float64 {
	l := a.limits
	t := jsx.NowMs()
	if t-l.medianAt < medianMemoTTLMs {
		return l.median
	}
	val := map[string]float64{}
	all := a.store.List()
	for _, hid := range []string{"claude", "codex"} {
		var list []*storeSession
		for _, s := range all {
			if s.Harness == hid {
				list = append(list, s)
			}
		}
		act := func(s *storeSession) float64 {
			if math.IsNaN(s.LastActivityAt) {
				return 0
			}
			return s.LastActivityAt
		}
		sort.SliceStable(list, func(i, j int) bool { return act(list[i]) > act(list[j]) })
		var spent []*float64
		for _, s := range list {
			if usd := a.costs.Spent(s.ID); usd != nil {
				spent = append(spent, usd)
			}
			if len(spent) == 20 {
				break
			}
		}
		if m := planning.MedianSessionUsd(spent); m != nil {
			val[hid] = *m
		}
	}
	l.median, l.medianAt = val, t
	return val
}

// limitsView is the limits payload with the recorded window samples attached.
func (a *App) limitsView() any { return a.attachSamples(a.src.limits()) }

func (a *App) attachSamples(raw any) (out any) {
	out = raw
	defer a.guard("limit samples")
	if a.ready { // from a part of the usage the window and its percentage are wrong, and replace saved samples
		a.limits.history.Observe(raw, jsx.NowMs())
	}
	if v := a.limits.history.Attach(raw); v != nil {
		return v
	}
	return raw
}

func (a *App) limitsChanged(l any) bool {
	k := limits.LimitsChangeKey(l)
	if k == a.limits.sent {
		return false
	}
	a.limits.sent = k
	return true
}
