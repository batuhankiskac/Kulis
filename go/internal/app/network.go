package app

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"kulis/internal/claudeauth"
	"kulis/internal/costs"
	"kulis/internal/credentials"
	"kulis/internal/event"
	"kulis/internal/extras"
	"kulis/internal/harness"
	"kulis/internal/history"
	"kulis/internal/jsx"
	"kulis/internal/limits"
	"kulis/internal/livelimits"
	knet "kulis/internal/net"
	"kulis/internal/updatecheck"
)

// The opt-out network features. Their goroutines run without a.mu, which they take only to hand a result over: a request
// can take long.

const networkPollEvery = 60 * time.Second

// network has a nil client for every feature that is off: by the user (KULIS_NET, limits.json) or in the demo.
type network struct {
	switches limits.Switches
	busy     sync.Mutex // one network tick at a time

	client     *knet.Client
	live       *livelimits.LiveLimits
	auth       *claudeauth.Auth
	openrouter *extras.OpenRouterPrices
	provStatus *extras.ProviderStatus
	update     *updatecheck.Check

	opencodeGoKeySeen atomic.Bool
}

// initNetwork builds the clients that need no login.
func (a *App) initNetwork(saved history.State) {
	env := envMap()
	n := &network{switches: limits.ResolveNetworkSwitches(a.limits.cfg, env, a.o.Demo || a.o.NoNetwork)}
	a.net = n
	if n.switches == (limits.Switches{}) {
		return
	}
	n.client = knet.New(knet.Config{Doer: a.o.NetDoer, Now: jsx.NowMs, Env: env})
	fetch := n.client.Fetch
	if n.switches.Prices {
		var cached any
		if net, ok := jsx.Object(saved.Sections["net"]); ok {
			cached = net["openrouter"]
		}
		n.openrouter = extras.NewOpenRouterPrices(fetch, jsx.NowMs, cached)
	}
	if n.switches.Status {
		n.provStatus = extras.NewProviderStatus(fetch, jsx.NowMs, func(t string) string { return a.red.StrN(t, 200) })
		if u := releasesURL(env, a.repo); u != "" {
			n.update = updatecheck.New(updatecheck.Options{Fetch: fetch, Current: a.version, URL: u, Now: jsx.NowMs})
		}
	}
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

// buildLive builds the poller of the live limits. Start calls it after the first scan.
func (a *App) buildLive() {
	n := a.net
	if !n.switches.Live {
		return
	}
	copts := credentials.Options{Env: &harness.Env{Home: a.o.Home, Platform: jsx.Platform()}, Home: a.o.Home, Now: jsx.NowMs}
	n.auth = claudeauth.New(claudeauth.Options{Now: jsx.NowMs, Store: credentials.NewClaudeCredentialStore(copts), Fetch: n.client.Fetch,
		Refresh: limits.ResolveClaudeTokenRefresh(a.limits.cfg, envMap(), false)})
	n.live = livelimits.New(livelimits.Options{
		Now: jsx.NowMs, Fetch: n.client.Fetch,
		Tokens: map[string]livelimits.TokenReader{
			"claude": n.auth.GetToken,
			"codex":  func() *credentials.Token { return credentials.ReadCodexToken(copts) },
			"opencode-go": func() *credentials.Token {
				k := credentials.ReadOwnOpencodeGoKey(copts, os.Getenv(credentials.OpencodeGoEnv))
				if k == nil {
					k = credentials.ReadOpencodeGoKey(copts)
				}
				if k != nil {
					n.opencodeGoKeySeen.Store(true) // only the fact; the key goes straight back to the poller
				}
				return k
			},
		},
		OnReading: func(provider string, reading event.LiveReading, at float64) {
			a.ifOpen(func() {
				if a.limits.ledger.IngestLive(provider, reading, at) {
					a.try("live limits", func() { a.emit("limits", a.limitsView()) })
				}
			})
		},
	})
}

// startNetwork starts the first poll and the 60 s network tick. Start calls it last: a quit before Start has returned
// ends the process without Close, which would cut off a token refresh between its request and the write-back.
func (a *App) startNetwork() {
	if a.net.client == nil {
		return
	}
	go a.networkTick()
	a.every(networkPollEvery, func() { go a.networkTick() })
}

// networkTick asks every feature whether a poll is due (they throttle and back off themselves). Takes a.mu.
func (a *App) networkTick() {
	n := a.net
	if !n.busy.TryLock() {
		return
	}
	defer n.busy.Unlock()
	var wg sync.WaitGroup
	if n.live != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a.try("live limits", n.live.PollAll)
		}()
	}
	a.pollPublic()
	wg.Wait()
}

// isClosed takes a.mu.
func (a *App) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
}

// pollPublic asks for what needs no login: prices, provider status, a new version. Takes a.mu.
func (a *App) pollPublic() {
	n := a.net
	if n.openrouter != nil {
		a.try("fallback prices", func() {
			a.mu.Lock()
			due := len(a.pricer.UnpricedModels()) > 0 || a.costs.Len(costs.NoPrice) > 0
			a.mu.Unlock()
			if due {
				before := n.openrouter.Status()["fetchedAt"]
				n.openrouter.Refresh()
				if !a.isClosed() && n.openrouter.Status()["fetchedAt"] != before {
					a.repriceUnpriced()
				}
			}
		})
	}
	if n.provStatus != nil && !a.isClosed() {
		a.try("provider status", func() {
			for _, prov := range slices.Sorted(maps.Keys(extras.StatusURLs)) {
				a.mu.Lock()
				errors := a.errorCount(prov)
				a.mu.Unlock()
				n.provStatus.MaybeFetch(prov, errors)
			}
		})
	}
	if n.update != nil && !a.isClosed() {
		a.try("update check", n.update.MaybeFetch)
	}
}

// What /api/health shows of the network features.

func (a *App) liveHealth() any {
	if a.net.live != nil {
		return a.net.live.Status()
	}
	return livelimits.New(livelimits.Options{}).Status() // every provider is off
}

func (a *App) networkHealth() any {
	sw := a.net.switches
	return map[string]any{"live": sw.Live, "prices": sw.Prices, "status": sw.Status}
}

func (a *App) updateHealth() any {
	if a.net.update != nil {
		return a.net.update.Get()
	}
	return map[string]any{"current": a.version, "latest": nil, "url": nil, "newer": false}
}

func (a *App) claudeAuthHealth() any {
	if a.net.auth != nil {
		return a.net.auth.Status()
	}
	return map[string]any{"enabled": false, "source": nil, "tokenState": nil, "lastRefreshAt": nil}
}
