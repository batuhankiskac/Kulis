package app

// Limits, limit history/alerts and the opt-out network features (app.js: createLimits, createLimitHistory,
// createLimitAlerts, resolveNetworkSwitches, createLiveLimits, createClaudeAuth, createOpenRouterPrices,
// createProviderStatus, createUpdateCheck). Demo mode constructs none of the network parts.
//
// Locking: everything here that touches app state runs under a.mu. Network polls run on their own goroutine
// without a.mu (they block on HTTP) and take a.mu only to hand a reading back.

import (
	"cmp"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/claudeauth"
	"kulis/internal/credentials"
	"kulis/internal/event"
	kextras "kulis/internal/extras"
	"kulis/internal/history"
	"kulis/internal/limithistory"
	"kulis/internal/limits"
	"kulis/internal/livelimits"
	knet "kulis/internal/net"
	"kulis/internal/planning"
	"kulis/internal/pricing"
	"kulis/internal/updatecheck"
)

const (
	spikeWindowMs      = 10 * 60_000
	unpricedEventsMax  = 20_000
	networkPollEvery   = 60 * time.Second
	medianMemoTTLMs    = 30_000
	fallbackPricedMax  = 200
	providerStatusList = "anthropic,openai"
)

type seenModel struct{ model, provider string }

type limitsWire struct {
	cfg  *limits.Config
	sw   limits.Switches
	lim  *limits.Limits // nil in demo
	hist *limithistory.History
	al   *planning.LimitAlerts

	net        *knet.Client
	live       *livelimits.LiveLimits
	auth       *claudeauth.Auth
	openrouter *kextras.OpenRouterPrices
	provStatus *kextras.ProviderStatus
	update     *updatecheck.Check

	opencodeGoKeySeen atomic.Bool
	recentErrors      map[string][]float64
	fallbackOrder     []seenModel // models priced only by the OpenRouter/demo fallback, first-seen order
	fallbackSet       map[seenModel]bool
	seenOrder         []seenModel                       // models seen unpriced or fallback-priced (persisted in history `net`)
	seenBy            map[seenModel]map[string]struct{} // sessions behind both lists (only with hidden.json)
	unpricedEvents    map[string]event.Event            // by usage key; at most unpricedEventsMax, the newest are kept
	medianAt          float64
	median            map[string]float64
	netBusy           sync.Mutex // one network tick at a time
}

func envMap() map[string]string {
	m := map[string]string{}
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 {
			m[kv[:i]] = kv[i+1:]
		}
	}
	return m
}

// initLimits builds the limits ledger, limit history/alerts and the network clients (all off in demo).
func (a *App) initLimits(saved *history.State) {
	l := &limitsWire{recentErrors: map[string][]float64{}, unpricedEvents: map[string]event.Event{}, fallbackSet: map[seenModel]bool{}, medianAt: math.Inf(-1)}
	a.lw = l
	var st history.State
	if saved != nil {
		st = *saved
	}
	l.hist = limithistory.New(limithistory.Options{State: mapOrNil(st.LimitSamples)})
	l.al = planning.NewLimitAlerts(planning.AlertsOptions{
		Alert: func(key, title, body string) { a.alertNote(key, title, body) },
		Now:   nowMs, State: mapOrNil(st.Alerts),
	})
	override := filepath.Join(a.o.Home, ".config", "kulis", "limits.json")
	if a.o.LimitsOverridePath != "" {
		override = a.o.LimitsOverridePath
	}
	l.cfg = limits.LoadConfig(limits.LoadOptions{BundledPath: filepath.Join(a.repo, "pricing", "limits.json"), OverridePath: override})
	env := envMap()
	l.sw = limits.ResolveNetworkSwitches(l.cfg, env, a.o.Demo)
	if a.o.Demo {
		return
	}
	l.lim = limits.New(limits.Options{
		Now: nowMs, Config: l.cfg, State: mapOrNil(st.Limits),
		ReadClaudeAccount: limits.NewClaudeAccountReader(limits.AccountReaderOptions{Home: a.o.Home,
			Env: &adapters.Env{Home: a.o.Home, Platform: platform()}}),
	})
	if a.o.NoNetwork {
		l.sw = limits.Switches{}
		return
	}
	l.net = knet.New(knet.Config{Doer: a.o.NetDoer, Now: nowMs, Env: env})
	fetch := l.net.Fetch
	if l.sw.Prices {
		var cached any
		if st.Net != nil {
			cached = st.Net["openrouter"]
		}
		l.openrouter = kextras.NewOpenRouterPrices(fetch, nowMs, cached)
	}
	if l.sw.Status {
		l.provStatus = kextras.NewProviderStatus(fetch, nowMs, func(t string) string { return a.red.StrN(t, 200) })
		if u := releasesURL(env, a.repo); u != "" {
			l.update = updatecheck.New(updatecheck.Options{Fetch: fetch, Current: packageVersion(a.repo), URL: u, Now: nowMs})
		}
	}
}

func mapOrNil(m map[string]any) any {
	if m == nil {
		return nil
	}
	return m
}

// releasesURL is KULIS_RELEASES_URL, else release.json {releasesApi} next to the repo (written by the release build).
func releasesURL(env map[string]string, repo string) string {
	if v := strings.TrimSpace(env["KULIS_RELEASES_URL"]); v != "" {
		return v
	}
	b, err := os.ReadFile(filepath.Join(repo, "release.json"))
	if err != nil {
		return ""
	}
	var j struct {
		ReleasesAPI any `json:"releasesApi"`
	}
	if json.Unmarshal(b, &j) != nil {
		return ""
	}
	if s, ok := j.ReleasesAPI.(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

// openrouterFallback is the pricer fallback for the OpenRouter catalogue (nil when prices are off).
func (a *App) openrouterFallback(model, provider string) *pricing.FallbackPrice {
	if a.lw == nil || a.lw.openrouter == nil {
		return nil
	}
	p := a.lw.openrouter.Lookup(model, provider)
	if p == nil {
		return nil
	}
	return &pricing.FallbackPrice{In: p.In, Out: p.Out, CacheRead: p.CacheRead}
}

// notePriced records fallback-priced / unpriced models and keeps unpriced usage for a later re-price.
func (a *App) notePriced(ev event.Event, model, provider string, p priceResult) {
	l := a.lw
	if l == nil || model == "" {
		return
	}
	k := seenModel{model, provider}
	if a.x.hiddenOn && (p.Basis == "unpriced" || p.Source == "openrouter") {
		if l.seenBy[k] == nil {
			if l.seenBy == nil {
				l.seenBy = map[seenModel]map[string]struct{}{}
			}
			l.seenBy[k] = map[string]struct{}{}
		}
		l.seenBy[k][ev.SessionID] = struct{}{}
	}
	if p.Source == "openrouter" && len(l.fallbackOrder) < fallbackPricedMax && !l.fallbackSet[k] {
		l.fallbackSet[k] = true
		l.fallbackOrder = append(l.fallbackOrder, k)
	}
	if (p.Basis == "unpriced" || p.Source == "openrouter") && len(l.seenOrder) < 200 {
		found := false
		for _, s := range l.seenOrder {
			if s == k {
				found = true
				break
			}
		}
		if !found {
			l.seenOrder = append(l.seenOrder, k)
		}
	}
	if p.Basis != "unpriced" {
		delete(l.unpricedEvents, ev.Key) // an older version of this call must not replace the priced one later
	} else if l.openrouter != nil {
		l.unpricedEvents[ev.Key] = ev
		if len(l.unpricedEvents) > unpricedEventsMax {
			for _, old := range sortedByTime(l.unpricedEvents)[:unpricedEventsMax/10] {
				delete(l.unpricedEvents, old.Key)
			}
		}
	}
}

// forgetSeenModels drops the models that only a forgotten session has used from the lists of models without a bundled
// price (R100-B8).
func (a *App) forgetSeenModels(sid string) {
	l := a.lw
	for k, sids := range l.seenBy {
		if _, ok := sids[sid]; !ok {
			continue
		}
		delete(sids, sid)
		if len(sids) > 0 {
			continue
		}
		delete(l.seenBy, k)
		delete(l.fallbackSet, k)
		same := func(m seenModel) bool { return m == k }
		l.fallbackOrder = slices.DeleteFunc(l.fallbackOrder, same)
		l.seenOrder = slices.DeleteFunc(l.seenOrder, same)
	}
}

// sortedByTime returns the events oldest first; one without a valid time counts as the oldest.
func sortedByTime(m map[string]event.Event) []event.Event {
	list := make([]event.Event, 0, len(m))
	for _, ev := range m {
		list = append(list, ev)
	}
	slices.SortFunc(list, func(x, y event.Event) int {
		if c := cmp.Compare(x.Ts, y.Ts); c != 0 {
			return c // NaN sorts first
		}
		return cmp.Compare(x.Key, y.Key)
	})
	return list
}

func (a *App) fallbackPricedView() []any {
	out := []any{}
	if a.lw == nil {
		return out
	}
	for _, k := range a.lw.fallbackOrder {
		out = append(out, map[string]any{"model": k.model, "provider": strOrNil(k.provider), "source": "openrouter"})
	}
	return out
}

func strOrNil(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// noteUsageLimits feeds the limits ledger and the provider error-spike window for one priced usage event.
func (a *App) noteUsageLimits(ev event.Event, provider string, p priceResult) {
	l := a.lw
	if l == nil {
		return
	}
	if l.lim != nil {
		api := math.NaN()
		if p.Api != nil {
			api = *p.Api
		}
		l.lim.AddUsage(limits.Usage{Key: ev.Key, Ts: ev.Ts, Harness: ev.Harness, Provider: provider, APIEquivalentUsd: api})
	}
	if ev.ErrorStatus != nil || ev.StopReason == "error" {
		a.noteError(provider, ev.Ts)
	}
}

func (a *App) observeLimitsEvent(ev event.Event) {
	if a.lw != nil && a.lw.lim != nil {
		a.lw.lim.Observe(ev)
	}
}

func (a *App) noteError(provider string, ts float64) {
	if provider == "" || math.IsNaN(ts) || math.IsInf(ts, 0) {
		return
	}
	l := a.lw
	cut := nowMsF() - spikeWindowMs
	if ts < cut {
		return // the first scan reads old sessions after the recent ones
	}
	xs := append(l.recentErrors[provider], ts)
	for len(xs) > 0 && xs[0] < cut {
		xs = xs[1:]
	}
	if len(xs) > 200 {
		xs = xs[len(xs)-200:]
	}
	l.recentErrors[provider] = xs
}

func (a *App) errorCount(provider string) float64 {
	cut := nowMsF() - spikeWindowMs
	n := 0
	for _, t := range a.lw.recentErrors[provider] {
		if t >= cut {
			n++
		}
	}
	return float64(n)
}

func nowMsF() float64 { return nowMs() }

// present reports whether a limit provider's harness is installed (opencode-go: omp holds its key).
func (a *App) present(harness string) bool {
	if harness == "opencode-go" {
		return a.lw.opencodeGoKeySeen.Load()
	}
	if a.registry == nil {
		return false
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
	l := a.lw
	t := nowMs()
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
		var costs []*float64
		for _, s := range list {
			c := a.costBySession[s.ID]
			if c == nil || c.n["billed"]+c.n["notional"] <= 0 || math.IsNaN(c.api) || math.IsInf(c.api, 0) {
				continue
			}
			v := math.Max(0, c.api)
			costs = append(costs, &v)
			if len(costs) == 20 {
				break
			}
		}
		if m := planning.MedianSessionUsd(costs); m != nil {
			val[hid] = *m
		}
	}
	l.median, l.medianAt = val, t
	return val
}

// limitsView is api.limits(): the limits payload with recorded window samples attached (redacted).
func (a *App) limitsView() any {
	var raw any
	if a.demoRun != nil {
		raw = a.demoRun.Limits(nowMs())
	} else if a.lw != nil && a.lw.lim != nil {
		raw = a.lw.lim.Compute(nowMs(), limits.ComputeOptions{Present: a.present, MedianSessionUsd: a.medianSessions()})
	} else {
		return nil
	}
	return a.out(a.attachSamples(raw))
}

func (a *App) attachSamples(raw any) (out any) {
	out = raw
	defer func() {
		if recover() != nil {
			out = raw
		}
	}()
	if a.ready { // from a part of the usage the window and its percentage are wrong, and replace saved samples (R101-C2)
		a.lw.hist.Observe(raw, nowMs())
	}
	if v := a.lw.hist.Attach(raw); v != nil {
		return v
	}
	return raw
}

func (a *App) limitsChanged(l any) bool {
	k := limits.LimitsChangeKey(l)
	if k == a.lastLimits {
		return false
	}
	a.lastLimits = k
	return true
}

func (a *App) limitsSummary(l any) any {
	if l == nil {
		return nil
	}
	return limits.SummarizeLimits(l)
}

func (a *App) observeLimitAlerts(l any) {
	defer func() { _ = recover() }()
	a.lw.al.Observe(l)
}

func (a *App) limitsState() any {
	if a.lw == nil || a.lw.lim == nil {
		return nil
	}
	return a.lw.lim.ExportState()
}

func (a *App) limitAlertsState() map[string]any {
	b, err := json.Marshal(a.lw.al.ExportState())
	if err != nil {
		return nil
	}
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func (a *App) limitSamplesState() map[string]any { return a.lw.hist.ExportState() }

// netState is history.json `net`: the OpenRouter cache for the models seen without a bundled price.
func (a *App) netState() map[string]any {
	l := a.lw
	if l == nil || l.openrouter == nil {
		return nil
	}
	seen := make([]kextras.Seen, 0, len(l.seenOrder))
	for _, k := range l.seenOrder {
		seen = append(seen, kextras.Seen{Model: k.model, Provider: k.provider})
	}
	c := l.openrouter.ExportCache(seen)
	if c == nil {
		return nil
	}
	if f, ok := c["fetchedAt"].(float64); !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	if p, ok := c["prices"].(map[string]any); !ok || len(p) == 0 {
		return nil
	}
	return map[string]any{"openrouter": c}
}

// health fields -----------------------------------------------------------------------------------------------

func (a *App) liveHealth() any {
	if a.lw != nil && a.lw.live != nil {
		return a.lw.live.Status()
	}
	return map[string]any{"claude": offLive(), "codex": offLive(), "opencode-go": offLive()}
}

func (a *App) networkHealth() any {
	sw := limits.Switches{}
	if a.lw != nil {
		sw = a.lw.sw
	}
	return map[string]any{"live": sw.Live, "prices": sw.Prices, "status": sw.Status}
}

func (a *App) updateHealth() any {
	if a.lw != nil && a.lw.update != nil {
		return a.lw.update.Get()
	}
	return map[string]any{"current": Version, "latest": nil, "url": nil, "newer": false}
}

func (a *App) claudeAuthHealth() any {
	if a.lw != nil && a.lw.auth != nil {
		return a.lw.auth.Status()
	}
	return map[string]any{"enabled": false, "source": nil, "tokenState": nil, "lastRefreshAt": nil}
}

func (a *App) pricingFallback() any {
	if a.lw != nil && a.lw.openrouter != nil {
		m := map[string]any{"source": "openrouter"}
		for k, v := range a.lw.openrouter.Status() {
			m[k] = v
		}
		return m
	}
	if a.o.Demo {
		return map[string]any{"source": "openrouter", "state": "demo", "fetchedAt": nil}
	}
	return nil
}

func (a *App) providerStatusView() any {
	if a.demoRun != nil {
		return a.out(a.demoRun.ProviderStatus(nowMs()))
	}
	if a.lw != nil && a.lw.provStatus != nil {
		return a.out(a.lw.provStatus.Get())
	}
	return map[string]any{}
}

// network -----------------------------------------------------------------------------------------------------

// buildNetwork builds the live poller (after the initial scan, as app.js does). Called with a.mu held.
func (a *App) buildNetwork() {
	l := a.lw
	if a.o.Demo || l == nil || l.net == nil {
		return
	}
	if l.sw.Live {
		env := envMap()
		refresh := limits.ResolveClaudeTokenRefresh(l.cfg, env, a.o.Demo)
		copts := credentials.Options{Env: &adapters.Env{Home: a.o.Home, Platform: platform()}, Home: a.o.Home, Now: nowMs, OpenDB: a.openCredentialDB()}
		store := credentials.NewClaudeCredentialStore(copts)
		l.auth = claudeauth.New(claudeauth.Options{Now: nowMs, Store: store, Fetch: l.net.Fetch, Refresh: refresh})
		l.live = livelimits.New(livelimits.Options{
			Now: nowMs, Fetch: l.net.Fetch,
			ReadClaudeToken: l.auth.GetToken,
			ReadCodexToken:  func() *credentials.Token { return credentials.ReadCodexToken(copts) },
			ReadOpencodeGoKey: func() *credentials.Token {
				k := credentials.ReadOpencodeGoKey(copts)
				if k != nil {
					l.opencodeGoKeySeen.Store(true) // only the fact; the key goes straight back to the poller
				}
				return k
			},
			Enabled: map[string]bool{"claude": true, "codex": true, "opencode-go": true},
			OnReading: func(provider string, reading any, at float64) {
				a.mu.Lock()
				defer a.mu.Unlock()
				if a.closed || !l.lim.IngestLive(provider, reading, at) {
					return
				}
				func() {
					defer func() { _ = recover() }()
					a.bus.Emit("limits", a.limitsView())
				}()
			},
		})
	}
}

// startNetwork starts the first poll and the 60 s network tick. Start calls it last: a quit before Start has returned
// ends the process without Close, which would cut off a token refresh between its request and the write-back.
func (a *App) startNetwork() {
	if a.o.Demo || a.lw == nil || a.lw.net == nil {
		return
	}
	go a.networkTick()
	a.timersDone.Add(1)
	go func() {
		defer a.timersDone.Done()
		t := time.NewTicker(networkPollEvery)
		defer t.Stop()
		for {
			select {
			case <-a.stopTimers:
				return
			case <-t.C:
				go a.networkTick()
			}
		}
	}()
}

func (a *App) openCredentialDB() func(p string) (credentials.DB, error) {
	return nil // credentials' default: a read-only SQLite open of omp's agent.db
}

// networkTick asks live limits / extras whether a poll is due (they throttle and back off themselves).
func (a *App) networkTick() {
	l := a.lw
	if !l.netBusy.TryLock() {
		return
	}
	defer l.netBusy.Unlock()
	defer func() { _ = recover() }()
	var wg sync.WaitGroup
	if l.live != nil {
		wg.Add(1)
		go func() { defer wg.Done(); defer func() { _ = recover() }(); l.live.PollAll() }()
	}
	a.extrasTick()
	wg.Wait()
}

func (a *App) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
}

func (a *App) extrasTick() {
	l := a.lw
	func() {
		defer func() { _ = recover() }()
		if l.openrouter != nil {
			a.mu.Lock()
			due := len(a.pricer.UnpricedModels()) > 0 || len(l.unpricedEvents) > 0
			a.mu.Unlock()
			if due {
				before := l.openrouter.Status()["fetchedAt"]
				l.openrouter.Refresh()
				if !a.isClosed() && l.openrouter.Status()["fetchedAt"] != before {
					a.repriceUnpriced()
				}
			}
		}
		if l.provStatus != nil && !a.isClosed() {
			for _, prov := range strings.Split(providerStatusList, ",") {
				a.mu.Lock()
				n := a.errorCount(prov)
				a.mu.Unlock()
				l.provStatus.MaybeFetch(prov, n)
			}
		}
	}()
	if l.update != nil && !a.isClosed() {
		l.update.MaybeFetch()
	}
}

// repriceUnpriced re-applies usage that arrived unpriced once a fallback refresh may have made its model priceable.
func (a *App) repriceUnpriced() {
	a.mu.Lock()
	defer a.mu.Unlock()
	l := a.lw
	if a.closed || l.openrouter == nil || len(l.unpricedEvents) == 0 {
		return
	}
	for _, ev := range sortedByTime(l.unpricedEvents) {
		s := a.store.Get(ev.SessionID)
		m, pr := ev.Model, ev.Provider
		if m == "" && s != nil {
			m = s.Model
		}
		if pr == "" && s != nil {
			pr = s.Provider
		}
		if m != "" && l.openrouter.Lookup(m, pr) != nil {
			delete(l.unpricedEvents, ev.Key)
			a.applyUsageEvent(ev, nil)
		}
	}
	a.statsMemo = nil
	a.flushDirty()
}
