package app

import (
	"path/filepath"
	"sync"
	"time"

	"kulis/internal/budget"
	"kulis/internal/config"
	"kulis/internal/demo"
	"kulis/internal/hidden"
	"kulis/internal/jsx"
	"kulis/internal/limits"
	"kulis/internal/pricing"
	"kulis/internal/project"
	"kulis/internal/safe"
	"kulis/internal/setupstatus"
	"kulis/internal/store"
	"kulis/internal/testhealth"
	"kulis/internal/vault"
)

// source is where the data comes from: this machine, or the invented scene of the demo. Start chooses it once;
// besides the payloads' `demo` field, only the project resolver and the network parts of limits_hooks.go still ask
// Options.Demo. The demo reads no file of the user and makes no network call.
type source interface {
	// userFile is the path of a file in ~/.config/kulis, "" when it must not be read.
	userFile(name string) string
	hidden() hidden.LoadResult
	budget() budget.LoadResult
	vault() (v *vault.Vault, root, reason string)
	setup() map[string]any

	fallbackPrice(model, provider string) *pricing.FallbackPrice
	project(cwd string) *project.Project
	reflog(root string) (string, bool)
	limits() any
	providerStatus() any
	hints() map[string]store.Hint
	health() (adapters []any, progress float64)

	load() // before the server listens
	scan() // when it does
	run()  // when the app is ready
	stop()
}

// ---- this machine -----------------------------------------------------------------------------------------------

type liveSource struct{ a *App }

func (s liveSource) userFile(name string) string {
	return filepath.Join(safe.KulisStateDir(s.a.o.Home), name)
}

func (s liveSource) hidden() hidden.LoadResult {
	return hidden.LoadConfig(hidden.LoadOptions{Home: s.a.o.Home})
}

func (s liveSource) budget() budget.LoadResult {
	return budget.LoadConfig(budget.LoadOptions{Home: s.a.o.Home, Hidden: s.a.hide.IsHiddenArchiveName})
}

func (s liveSource) vault() (v *vault.Vault, root, reason string) {
	vc := s.a.vaultConfig()
	if !vc.Connected {
		return nil, "", vc.Reason
	}
	return vault.New(vault.Options{Root: vc.Root, HidePrivate: vc.HidePrivate}), vc.Root, ""
}

func (a *App) vaultConfig() config.VaultConfig {
	flag := ""
	if a.o.VaultPath != nil {
		flag = *a.o.VaultPath
	}
	return config.ReadVaultConfig(config.Options{Home: a.o.Home, Flag: flag})
}

func (s liveSource) setup() map[string]any { return s.a.readSetup() }

func (s liveSource) fallbackPrice(model, provider string) *pricing.FallbackPrice {
	return s.a.openrouterFallback(model, provider)
}

func (s liveSource) project(cwd string) *project.Project { return s.a.x.resolver.ResolveProject(cwd) }

func (s liveSource) reflog(root string) (string, bool) { return s.a.x.resolver.ReadReflog(root) }

func (s liveSource) limits() any {
	return s.a.lw.lim.Compute(jsx.NowMs(), limits.ComputeOptions{Present: s.a.present, MedianSessionUsd: s.a.medianSessions()})
}

func (s liveSource) providerStatus() any { return s.a.providerStatusView() }

func (s liveSource) hints() map[string]store.Hint {
	raw := s.a.registry.LiveHints()
	entries := make([]store.HintEntry, len(raw))
	for i, h := range raw {
		entries[i] = store.HintEntry{SessionID: h.SessionID, Pid: h.Pid, RegistryStatus: h.RegistryStatus, UpdatedAt: h.UpdatedAt}
	}
	hints := store.MergeHints(entries, nil)
	s.a.syncPendingStarts(hints)
	return hints
}

func (s liveSource) health() (ads []any, progress float64) {
	for _, h := range s.a.registry.Health() {
		id, _ := h["id"].(string)
		l, c := harnessMeta(id)
		if v, ok := h["label"].(string); ok && v != "" {
			l = v
		}
		if v, ok := h["color"].(string); ok && v != "" {
			c = v
		}
		h["label"], h["color"] = l, c
		ads = append(ads, h)
	}
	return ads, s.a.registry.Progress()
}

func (s liveSource) load() { s.a.setupRegistry() }

func (s liveSource) scan() { s.a.firstScan() }

func (s liveSource) run() {
	a := s.a
	a.mu.Lock()
	a.checkPrices(jsx.NowMs())
	a.try("limit alerts", func() { a.lw.al.Observe(a.limitsView()) })
	a.try("budget", func() { a.x.budgetAl.Observe(a.budgetNow(), jsx.NowMs()) })
	a.mu.Unlock()
	a.every(5*time.Minute, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if !a.closed {
			a.checkPrices(jsx.NowMs())
		}
	})
	if a.vault != nil {
		a.try("vault watcher", func() {
			a.vaultWatch = vault.NewWatcher(vault.WatchOptions{Root: a.vaultRoot, Vault: a.vault, OnRev: func(p map[string]any) { a.emit("vault", p) }})
		})
	}
}

func (s liveSource) stop() {
	if s.a.vaultWatch != nil {
		s.a.vaultWatch.Stop()
	}
}

// ---- the demo ---------------------------------------------------------------------------------------------------

type demoSource struct {
	a      *App
	scene  *demo.Demo
	live   *hintMap
	prices map[string]demo.FallbackPrice
}

func newDemoSource(a *App) *demoSource {
	seed := 42
	if a.o.Seed != nil {
		seed = *a.o.Seed
	}
	s := &demoSource{a: a, live: &hintMap{m: map[string]store.Hint{}}}
	s.scene = demo.New(demo.Options{Seed: seed, Emit: a.ingestLocked, LiveHints: s.live})
	s.prices = s.scene.OpenrouterPrices()
	return s
}

func (s *demoSource) userFile(string) string { return "" }

func (s *demoSource) hidden() hidden.LoadResult { return hidden.LoadResult{} }

func (s *demoSource) budget() budget.LoadResult {
	cfg, _ := budget.NormalizeConfig(map[string]any{"dailyUsd": 25.0, "weeklyUsd": 80.0, "monthlyUsd": 200.0})
	return budget.LoadResult{Config: cfg}
}

func (s *demoSource) vault() (v *vault.Vault, root, reason string) {
	return vault.New(vault.Options{Root: vault.DemoVaultRoot, FS: vault.DemoVaultFS()}), vault.DemoVaultRoot, ""
}

func (s *demoSource) setup() map[string]any { return setupstatus.DemoSetup() }

func (s *demoSource) fallbackPrice(model, _ string) *pricing.FallbackPrice {
	p, ok := s.prices[model]
	if !ok {
		return nil
	}
	return &pricing.FallbackPrice{In: p.In, Out: p.Out, CacheRead: p.CacheRead, CacheWrite: p.CacheWrite}
}

func (s *demoSource) project(cwd string) *project.Project {
	p := s.scene.ProjectOf(cwd)
	return &project.Project{Key: p.Key, Name: p.Name, Root: "/demo/" + p.Name}
}

func (s *demoSource) reflog(root string) (string, bool) {
	t := s.scene.Reflog(root)
	return t, t != ""
}

func (s *demoSource) limits() any { return s.scene.Limits(jsx.NowMs()) }

func (s *demoSource) providerStatus() any { return s.scene.ProviderStatus(jsx.NowMs()) }

func (s *demoSource) hints() map[string]store.Hint { return s.live.copy() }

func (s *demoSource) health() (ads []any, progress float64) {
	counts := map[string]int{}
	for _, x := range s.a.store.List() {
		counts[x.Harness]++
	}
	for _, id := range []string{"claude", "omp", "codex", "vibe", "agy"} { // the harnesses of the scene
		l, c := harnessMeta(id)
		ads = append(ads, map[string]any{"id": id, "label": l, "color": c, "state": "ok", "reason": "demo data",
			"sessions": counts[id], "badLines": 0, "lastScanAt": jsx.NowMs()})
	}
	return ads, 1
}

func (s *demoSource) load() {
	s.a.mu.Lock()
	defer s.a.mu.Unlock()
	s.a.ingest(s.scene.History())
	for _, d := range demo.Diagnostics(jsx.NowMs()) {
		for _, ev := range d.Events {
			s.a.x.tools.Observe(&ev)
			s.a.x.tests.Observe(&ev, testhealth.Meta{Project: d.Project, Harness: ev.Harness})
		}
	}
}

func (s *demoSource) scan() {}

func (s *demoSource) run() {
	s.scene.Start()
	s.a.mu.Lock()
	s.a.tickOnce(false, 0)
	s.a.mu.Unlock()
}

func (s *demoSource) stop() { s.scene.Stop() }

// hintMap is the demo's live-hint sink (demo.Hints), read by tick.
type hintMap struct {
	mu sync.Mutex
	m  map[string]store.Hint
}

func (h *hintMap) Set(id string, alive bool, status string) {
	h.mu.Lock()
	a := alive
	h.m[id] = store.Hint{PidAlive: &a, RegistryStatus: status}
	h.mu.Unlock()
}
func (h *hintMap) Delete(id string) { h.mu.Lock(); delete(h.m, id); h.mu.Unlock() }
func (h *hintMap) copy() map[string]store.Hint {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]store.Hint, len(h.m))
	for k, v := range h.m {
		out[k] = v
	}
	return out
}
