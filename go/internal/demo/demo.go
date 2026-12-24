// Package demo: the deterministic synthetic scenario for --demo, screenshots and tests.
//
// Invariants: no fs, no os, no env, no home-directory access; everything is fictional
// (/home/demo/...). History depends only on (seed, now() sampled ONCE at New, time zone). Live ticks use a second
// PRNG stream (seed + 1) and the injected now() for timestamps only. With the same seed and clock, History() and
// the Start()/Step() emissions equal the original JS ones event for event (pinned by the parity test against testdata
// recorded from the original JS implementation; frozen). The live scene is bounded by LiveCap.
package demo

import (
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/planning"
)

// Hints is the live-hint sink the app's liveness reads (the JS liveHints Map): the demo sets
// {pidAlive:true, registryStatus:'busy'|'waiting'} for the sessions it drives and deletes the entry when a
// session ends. Implementations must be safe for concurrent use (Step runs on the ticker goroutine).
type Hints interface {
	Set(id string, pidAlive bool, registryStatus string)
	Delete(id string)
}

// Options configure New. Zero values take the JS defaults: Seed 0 is a valid seed, so callers pass 42 for the
// JS default; Now defaults to the wall clock; IntervalMs to 1200; Location (the "local time" of the calendar
// days in History) to time.Local.
type Options struct {
	Seed       int
	Now        func() float64
	Emit       func([]event.Event)
	LiveHints  Hints
	IntervalMs float64
	Location   *time.Location
}

// FallbackPrice is a public-catalog price in USD per 1M tokens (OpenrouterPrices).
type FallbackPrice struct {
	In         float64  `json:"in"`
	Out        float64  `json:"out"`
	CacheRead  *float64 `json:"cacheRead,omitempty"`
	CacheWrite *float64 `json:"cacheWrite,omitempty"`
}

// Project is the demo stand-in for the project resolver. Root is always "" (JS null).
type Project struct {
	Key  string `json:"key"`
	Name string `json:"name"`
	Root string `json:"-"`
}

type liveSess struct {
	spec      *spec
	em        *emitter
	endTick   int
	waitUntil int
	rate      float64
	isChild   bool
}

type linger struct {
	at int
	em *emitter
}

type pendingSpawn struct {
	due  int
	kind string
}

// Demo is one demo instance (createDemo).
type Demo struct {
	seed  int
	now   func() float64
	emit  func([]event.Event)
	hints Hints
	ivl   time.Duration
	loc   *time.Location
	t0    float64

	mu        sync.Mutex
	stopCh    chan struct{}
	rng       *rng
	liveIDs   []string
	live      map[string]*liveSess
	pending   []pendingSpawn
	lingerIDs []string
	lingering map[string]*linger
	tick      int
	subTarget int
	spawned   bool

	insight *struct{ a, b, c *emitter }
	pn      int
	wf      *struct {
		em       *emitter
		id       string
		phase, n int
	}
	tasks *struct {
		em   *emitter
		done int
	}
}

// New is createDemo(opts).
func New(o Options) *Demo {
	if o.Now == nil {
		o.Now = jsx.NowMs
	}
	if o.Emit == nil {
		o.Emit = func([]event.Event) {}
	}
	if o.IntervalMs <= 0 {
		o.IntervalMs = 1200
	}
	if o.Location == nil {
		o.Location = time.Local
	}
	return &Demo{seed: o.Seed, now: o.Now, emit: o.Emit, hints: o.LiveHints, ivl: time.Duration(float64(o.IntervalMs * float64(time.Millisecond))),
		loc: o.Location, t0: o.Now(), rng: makeRng(o.Seed + 1), live: map[string]*liveSess{}, lingering: map[string]*linger{}}
}

// History returns ~30 days of finished sessions. It is regenerated on each call (pure in seed, t0 and zone), so
// the caller owns the events and nothing stays cached.
func (d *Demo) History() []event.Event { return genHistory(d.seed, d.t0, d.loc) }

// LiveCount is the number of live sessions the demo drives (roots + subagents).
func (d *Demo) LiveCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.liveIDs)
}

func (d *Demo) setHint(id, status string) {
	if d.hints != nil {
		d.hints.Set(id, true, status)
	}
}

func (d *Demo) clearHint(id string) {
	if d.hints != nil {
		d.hints.Delete(id)
	}
}

func (d *Demo) liveSet(id string, s *liveSess) {
	if _, ok := d.live[id]; !ok {
		d.liveIDs = append(d.liveIDs, id)
	}
	d.live[id] = s
}

func (d *Demo) liveDelete(id string) {
	if _, ok := d.live[id]; !ok {
		return
	}
	delete(d.live, id)
	d.liveIDs = removeID(d.liveIDs, id)
}

func removeID(ids []string, id string) []string {
	for i, x := range ids {
		if x == id {
			return append(ids[:i:i], ids[i+1:]...)
		}
	}
	return ids
}

func (d *Demo) spawn(kind string, evs *[]event.Event, parent *spec) *spec {
	s := makeSpec(d.rng, kind, "", parent)
	em := &emitter{s: s}
	ts := d.now()
	var life int
	if parent != nil {
		life = d.rng.intn(25, 75)
	} else {
		life = d.rng.intn(70, 200)
	}
	endTick := d.tick + life
	if parent != nil {
		endTick = min(endTick, d.live[parent.id].endTick-2)
	}
	rate := 0.65
	if parent != nil {
		rate = 0.55
	}
	d.liveSet(s.id, &liveSess{spec: s, em: em, endTick: max(endTick, d.tick+6), rate: rate, isChild: parent != nil})
	// The parent's delegation call comes first (Task <short description>), as in a real Claude Code transcript.
	if parent != nil {
		*evs = append(*evs, d.live[parent.id].em.call(ts-1, "Task", s.title, nil))
	}
	*evs = append(*evs, em.session(ts), em.titleEv(ts+1))
	*evs = append(*evs, em.usage(ts+2, makeTokens(d.rng, s)))
	d.setHint(s.id, "busy")
	return s
}

func (d *Demo) spawnTree(evs *[]event.Event, rootKind string, subs int) {
	root := d.spawn(rootKind, evs, nil)
	if subs < 0 {
		d.subTarget = d.rng.intn(3, 6)
	} else {
		d.subTarget = subs
	}
	for i := 0; i < d.subTarget && len(d.liveIDs) < LiveCap; i++ {
		d.spawn("claude-sub", evs, root)
	}
}

func (d *Demo) spawnKind(kind string, evs *[]event.Event) {
	if kind == "claude" {
		d.spawnTree(evs, "claude", -1)
	} else {
		d.spawn(kind, evs, nil)
	}
}

var (
	wfPhases  = []string{"Review", "Verify", "Fix", "Final"}
	taskSteps = []string{"Read the failing checkout spec", "Reproduce the flaky retry", "Patch the retry backoff", "Add a regression test", "Run the full suite", "Write the changelog entry"}
	nextKinds = []string{"claude", "claude", "omp", "omp-nim", "omp-local", "omp-flaky", "codex", "vibe"}
	openKinds = []string{"omp-local", "omp-flaky", "ctx82", "ctx96", "ctxunk", "codex", "vibe", "omp", "omp-nim"}
)

const (
	wfRun        = "wf_demo-0001"
	conflictFile = "/home/demo/acme-api/src/routes/orders.ts"
)

func (d *Demo) planEv(em *emitter, ts float64, p *event.Plan) event.Event {
	e := em.plan(ts, p, d.pn)
	d.pn++
	return e
}

func (d *Demo) wfJournal(em *emitter, ts float64, j *event.Journal) event.Event {
	return d.planEv(em, ts, &event.Plan{Source: "workflow", Op: "phase", RunID: wfRun, Journal: j})
}

// Step advances the live scene by one tick and emits its events (if any).
func (d *Demo) Step() {
	evs := d.step()
	if len(evs) > 0 {
		d.emit(evs)
	}
}

func (d *Demo) step() []event.Event {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.tick++
	tick := d.tick
	r := d.rng
	var evs []event.Event
	ts := d.now()
	childCount := map[string]int{}
	for _, id := range d.liveIDs {
		if p := d.live[id].spec.parentID; p != "" {
			childCount[p]++
		}
	}

	// Lingering roots (ended a turn, never exited) are closed after ~2 min.
	for _, id := range append([]string(nil), d.lingerIDs...) {
		if l := d.lingering[id]; tick-l.at > 100 {
			evs = append(evs, l.em.exit(ts))
			delete(d.lingering, id)
			d.lingerIDs = removeID(d.lingerIDs, id)
		}
	}
	// Finishes: children first; a root waits until its children are gone.
	for _, id := range append([]string(nil), d.liveIDs...) {
		s := d.live[id]
		if tick < s.endTick || childCount[id] != 0 {
			continue
		}
		evs = append(evs, s.em.message(ts, r), s.em.end(ts+1))
		lg := s.spec.parentID == "" && len(d.lingerIDs) < lingerMax && r.chance(0.3)
		if lg {
			d.lingering[id] = &linger{at: tick, em: s.em}
			d.lingerIDs = append(d.lingerIDs, id)
		} else {
			evs = append(evs, s.em.exit(ts+2))
		}
		d.liveDelete(id)
		d.clearHint(id)
		if p := s.spec.parentID; p != "" {
			c, ok := childCount[p]
			if !ok || c == 0 {
				c = 1
			}
			childCount[p] = c - 1
		} else {
			next := pick(r, nextKinds)
			due := tick + r.intn(2, 5)
			k := s.spec.fillKind
			if k == "" {
				k = next
			}
			d.pending = append(d.pending, pendingSpawn{due, k})
		}
	}
	// Periodic extra subagents for living orchestrators (never past the live cap).
	for _, id := range append([]string(nil), d.liveIDs...) {
		if len(d.liveIDs) >= LiveCap {
			break
		}
		s := d.live[id]
		if s.spec.harness == "claude" && !s.isChild && childCount[s.spec.id] < 6 && s.endTick-tick > 15 && r.chance(0.05) {
			d.spawn("claude-sub", &evs, s.spec)
			childCount[s.spec.id]++
		}
	}
	// Due spawns; a root replacement waits while the stage is at the cap.
	for i := len(d.pending) - 1; i >= 0; i-- {
		if d.pending[i].due > tick {
			continue
		}
		if len(d.liveIDs) >= LiveCap-1 {
			d.pending[i].due = tick + 3
			continue
		}
		k := d.pending[i].kind
		d.spawnKind(k, &evs)
		d.pending = append(d.pending[:i], d.pending[i+1:]...)
	}
	// Activity and waiting toggles.
	for _, id := range d.liveIDs {
		s := d.live[id]
		if s.waitUntil > tick {
			continue
		}
		if s.waitUntil != 0 && s.waitUntil <= tick {
			s.waitUntil = 0
			d.setHint(id, "busy")
		}
		if !s.isChild && r.chance(0.03) {
			s.waitUntil = tick + r.intn(3, 6)
			d.setHint(id, "waiting")
			continue
		}
		if r.chance(s.rate) {
			evs = append(evs, s.em.usage(ts, makeTokens(r, s.spec)))
			if r.chance(0.8) {
				evs = append(evs, s.em.liveTool(ts+1, r))
			}
			if r.chance(0.12) {
				evs = append(evs, s.em.message(ts+2, r))
			}
		}
	}
	// Keep the insight scene alive without any rng.
	if in := d.insight; in != nil {
		if tick%50 == 0 {
			evs = append(evs, in.a.call(ts, "Edit", "src/routes/orders.ts", []string{conflictFile}), in.b.call(ts+1, "edit", "src/routes/orders.ts", []string{conflictFile}))
		}
		if tick%25 == 0 {
			evs = append(evs, in.c.call(ts, "shell", "npm test", nil))
		}
	}
	// Pipeline scenes.
	if wf := d.wf; wf != nil && d.live[wf.id] != nil && tick%25 == 0 && wf.phase < len(wfPhases)-1 {
		for i := 1; i <= 2; i++ {
			evs = append(evs, d.wfJournal(wf.em, ts+float64(i), &event.Journal{Type: "result", AgentID: "demo-a" + strconv.Itoa(wf.n-2+i)}))
		}
		wf.phase++
		for i := 1; i <= 2; i++ {
			evs = append(evs, d.wfJournal(wf.em, ts+2+float64(i), &event.Journal{Type: "started", Phase: wfPhases[wf.phase], Label: "worker-" + strconv.Itoa(wf.n+i), AgentID: "demo-a" + strconv.Itoa(wf.n+i)}))
		}
		wf.n += 2
	}
	if tk := d.tasks; tk != nil && tick%50 == 0 && tk.done < len(taskSteps) {
		evs = append(evs, d.planEv(tk.em, ts, &event.Plan{Source: "tasks", Op: "advance"}))
		tk.done++
	}
	return evs
}

// attentionScene: backdated sessions that sit in each attention state; they stay quiet on purpose.
func (d *Demo) attentionScene(evs *[]event.Event) {
	ts := d.now()
	r := d.rng
	perm := makeSpec(r, "omp", "", nil)
	pe := &emitter{s: perm}
	*evs = append(*evs, pe.session(ts-120_000), pe.titleEv(ts-119_000), pe.usage(ts-100_000, makeTokens(r, perm)))
	*evs = append(*evs, pe.call(ts-95_000, "read", "src/routes/orders.ts", nil), pe.progress(ts-94_000, true), pe.progress(ts-93_000, false))
	*evs = append(*evs, pe.usage(ts-62_000, makeTokens(r, perm)))
	*evs = append(*evs, pe.call(ts-61_000, "bash", "git push origin feature/csv-export", nil))
	d.setHint(perm.id, "busy")

	quiet := makeSpec(r, "codex", "", nil)
	qe := &emitter{s: quiet}
	*evs = append(*evs, qe.session(ts-150_000), qe.titleEv(ts-149_000), qe.usage(ts-80_000, makeTokens(r, quiet)))
	*evs = append(*evs, qe.call(ts-75_000, "shell", "npm run build", nil))
	d.setHint(quiet.id, "busy")

	stall := makeSpec(r, "claude", "", nil)
	se := &emitter{s: stall}
	*evs = append(*evs, se.session(ts-16*minMs), se.titleEv(ts-16*minMs+1000), se.usage(ts-15*minMs, makeTokens(r, stall)))
	*evs = append(*evs, se.say(ts-12*minMs, "Also cover the refund path, please.", "user"))
	for _, c := range []string{"demo-agent-1", "demo-agent-2", "demo-agent-3"} {
		*evs = append(*evs, d.planEv(se, ts-11*minMs, &event.Plan{Source: "agents", Op: "upsert", CallID: c, Bg: true}))
	}
	*evs = append(*evs, d.planEv(se, ts-10*minMs, &event.Plan{Source: "agents", Op: "finish", CallID: "demo-agent-1"}))
	d.setHint(stall.id, "busy")
}

// insightScene: one same-file conflict pair and one stuck loop, all fixed (no rng).
func (d *Demo) insightScene(evs *[]event.Event) {
	ts := d.now()
	tok := event.Tokens{In: 1200, Out: 600, CacheRead: 30000}
	mk := func(harness, id, project, model, provider, title, branch string) *emitter {
		return &emitter{s: &spec{harness: harness, id: id, project: project, cwd: "/home/demo/" + project, title: title, model: model, provider: provider, branch: branch}}
	}
	a := mk("claude", "demo-claude-merge-a", "acme-api", "claude-sonnet-4-5", "anthropic", "Add pagination to orders endpoint", "feature/csv-export")
	b := mk("omp", "demo-omp-merge-b", "acme-api", "claude-sonnet-4-5", "anthropic", "Fix flaky checkout test", "feature/csv-export")
	c := mk("codex", "demo-codex-loop-c", "lantern-sandbox", "codex-preview-unlisted", "openai", "Investigate memory leak in worker", "main")
	cf := []string{conflictFile}
	*evs = append(*evs, a.session(ts-7*minMs), a.titleEv(ts-7*minMs+1000), a.usage(ts-6*minMs, tok), a.call(ts-90_000, "Edit", "src/routes/orders.ts", cf))
	*evs = append(*evs, b.session(ts-6*minMs), b.titleEv(ts-6*minMs+1000), b.usage(ts-5*minMs, tok), b.call(ts-40_000, "edit", "src/routes/orders.ts", []string{conflictFile}))
	*evs = append(*evs, c.session(ts-6*minMs), c.titleEv(ts-6*minMs+1000), c.usage(ts-5*minMs, tok))
	for i := 6; i >= 1; i-- {
		*evs = append(*evs, c.call(ts-float64(float64(i)*30_000), "shell", "npm test", nil))
	}
	for _, x := range []*emitter{a, b, c} {
		d.setHint(x.s.id, "busy")
	}
	d.insight = &struct{ a, b, c *emitter }{a, b, c}
}

// pipelineWorkflow: the opening orchestrator (first live root) runs a saved workflow.
func (d *Demo) pipelineWorkflow(evs *[]event.Event) {
	var root *liveSess
	for _, id := range d.liveIDs {
		if !d.live[id].isChild {
			root = d.live[id]
			break
		}
	}
	if root == nil {
		return
	}
	ts := d.now()
	d.wf = &struct {
		em       *emitter
		id       string
		phase, n int
	}{em: root.em, id: root.spec.id}
	*evs = append(*evs, d.planEv(root.em, ts+3, &event.Plan{Source: "workflow", Op: "phase", RunID: wfRun, Phases: append([]string(nil), wfPhases...), HasPhases: true}))
	*evs = append(*evs, d.wfJournal(root.em, ts+4, &event.Journal{Type: "launched"}))
	for _, a := range []string{"a1", "a2"} {
		*evs = append(*evs, d.wfJournal(root.em, ts+5, &event.Journal{Type: "started", Phase: wfPhases[0], Label: "reviewer-" + a, AgentID: "demo-" + a}))
	}
	d.wf.n = 2
}

// pipelineTasks: the claude agent of the conflict pair keeps a task list.
func (d *Demo) pipelineTasks(evs *[]event.Event) {
	if d.insight == nil {
		return
	}
	ts := d.now()
	d.tasks = &struct {
		em   *emitter
		done int
	}{d.insight.a, 2}
	steps := make([]event.PlanStep, len(taskSteps))
	for i, text := range taskSteps {
		st := "pending"
		if i < 2 {
			st = "completed"
		} else if i == 2 {
			st = "in_progress"
		}
		steps[i] = event.PlanStep{Text: text, Status: st}
	}
	*evs = append(*evs, d.planEv(d.tasks.em, ts-80_000, &event.Plan{Source: "tasks", Op: "replace", Steps: steps, HasSteps: true}))
}

// Start emits the live opening scene synchronously (once per instance), then ticks every IntervalMs on a
// goroutine. Start after Stop only resumes the ticker.
func (d *Demo) Start() {
	d.mu.Lock()
	if d.stopCh != nil {
		d.mu.Unlock()
		return
	}
	var evs []event.Event
	opening := !d.spawned
	if opening {
		d.spawned = true
		d.spawnTree(&evs, "ctx35", 3)
		d.pipelineWorkflow(&evs)
		for _, k := range openKinds {
			if len(d.liveIDs) < LiveCap {
				d.spawn(k, &evs, nil)
			}
		}
		d.attentionScene(&evs)
		d.insightScene(&evs)
		d.pipelineTasks(&evs)
	}
	stop := make(chan struct{})
	d.stopCh = stop
	d.mu.Unlock()
	if opening {
		d.emit(evs)
	}
	go func() {
		tk := time.NewTicker(d.ivl)
		defer tk.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tk.C:
				select {
				case <-stop:
					return
				default:
				}
				d.Step()
			}
		}
	}()
}

// Stop halts the ticker (idempotent).
func (d *Demo) Stop() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.stopCh != nil {
		close(d.stopCh)
		d.stopCh = nil
	}
}

// Limits is the synthetic /api/limits payload: fictional, deterministic in (t0, at).
func (d *Demo) Limits(at float64) map[string]any {
	t0 := d.t0
	mins := math.Max(0, (at-t0)/minMs)
	wave := func(period, amp float64) float64 {
		return float64(amp * math.Sin(float64((float64((mins/period)*2))*math.Pi)))
	}
	fiveStart := float64(math.Floor(t0/hourMs)*hourMs) - 2*hourMs
	fiveReset := fiveStart + 5*hourMs
	for fiveReset <= at {
		fiveReset += 5 * hourMs
	}
	fivePct := jsx.Round(float64(math.Min(96, 31+float64(mins*0.15))*10)) / 10
	roll := func(r, period float64) float64 {
		for r <= at {
			r += period
		}
		return r
	}
	weekReset := roll(float64(math.Floor(t0/dayMs)*dayMs)+3*dayMs+8*hourMs, 7*dayMs)
	codexFive := roll(t0+3*hourMs, 5*hourMs)
	codexWeek := roll(t0+4*dayMs, 7*dayMs)
	weekPct := jsx.Round(float64(math.Min(99, 57.5+float64(mins*0.02))*10)) / 10
	proj := func(pct, perHour, reset float64) map[string]any {
		fullAt := jsx.Round(at + float64(((100-pct)/perHour)*hourMs))
		var fa any
		if fullAt < reset {
			fa = fullAt
		}
		return map[string]any{"pctPerHour": perHour, "fullAt": fa}
	}
	win := func(w map[string]any, source string, ageMs, perHour, usdPerPct, medianUsd float64) map[string]any {
		used := w["usedPct"].(float64)
		reset := w["resetsAt"].(float64)
		w["source"] = source
		w["ageMs"] = ageMs
		w["planning"] = planning.PlanWindow(planning.Window{UsedPct: used, ResetsAt: reset}, planning.PlanOptions{
			Samples: []planning.Sample{
				{Ts: at - hourMs, UsedPct: math.Max(0, used-perHour), ResetsAt: math.NaN()},
				{Ts: at, UsedPct: used, ResetsAt: math.NaN()},
			},
			UsdPerPct: usdPerPct, MedianSessionUsd: medianUsd, Now: at,
		}).Map()
		return w
	}
	nan := math.NaN()
	return map[string]any{
		"generatedAt": at,
		"providers": []any{
			map[string]any{
				"id": "claude", "label": "Claude", "plan": map[string]any{"name": "Max 5x", "monthlyUsd": 100.0}, "source": "estimate", "asOf": at - 2*minMs,
				"note": "Estimated from local Claude Code usage; last official reading 2 min ago",
				"windows": []any{
					win(map[string]any{"id": "five_hour", "label": "5-hour", "usedPct": fivePct, "estimated": false, "resetsAt": fiveReset, "windowMs": 5 * hourMs, "projection": proj(fivePct, 9, fiveReset), "localUsd": jsx.Round(float64((float64(fivePct*0.42))*100)) / 100}, "live", 2*minMs, 9, 0.42, 1.8),
					win(map[string]any{"id": "seven_day", "label": "Weekly", "usedPct": weekPct, "estimated": true, "resetsAt": weekReset, "windowMs": 7 * dayMs, "projection": proj(weekPct, 1.2, weekReset), "localUsd": jsx.Round(float64((float64(weekPct*3.9))*100)) / 100}, "estimated", 2*dayMs+3*hourMs, 1.2, 3.9, 1.8),
				},
				"rates": []any{}, "value": map[string]any{"apiEquivalentUsd30d": 1184.37, "planUsd": 100.0},
			},
			map[string]any{
				"id": "codex", "label": "Codex", "plan": map[string]any{"name": "Plus", "monthlyUsd": 20.0}, "source": "transcript", "asOf": at - 7*minMs, "note": nil,
				"windows": []any{
					win(map[string]any{"id": "primary", "label": "5-hour", "usedPct": 22.0, "estimated": false, "resetsAt": codexFive, "windowMs": 5 * hourMs, "projection": map[string]any{"pctPerHour": 4.5, "fullAt": nil}, "localUsd": 3.81}, "cached", 7*minMs, 4.5, nan, 0.6),
					win(map[string]any{"id": "secondary", "label": "Weekly", "usedPct": 41.0, "estimated": false, "resetsAt": codexWeek, "windowMs": 7 * dayMs, "projection": nil, "localUsd": 27.4}, "cached", 7*minMs, 0.3, nan, 0.6),
				},
				"rates": []any{}, "value": map[string]any{"apiEquivalentUsd30d": 86.2, "planUsd": 20.0},
			},
			map[string]any{
				"id": "nvidia-nim", "label": "NVIDIA NIM", "plan": nil, "source": "local", "asOf": at, "note": "free tier: 40 requests per minute per API key",
				"windows": []any{}, "rates": []any{map[string]any{"id": "rpm", "label": "Requests / min", "used": math.Max(0, jsx.Round(14+wave(3, 9))), "cap": 40.0, "windowMs": minMs}}, "value": nil,
			},
			map[string]any{"id": "agy", "label": "Antigravity", "plan": nil, "source": "none", "asOf": nil, "note": "no local limit data", "windows": []any{}, "rates": []any{}, "value": nil},
		},
	}
}

// ProviderStatus is the fictional status-page summary (one incident on the Anthropic page).
func (d *Demo) ProviderStatus(at float64) map[string]any {
	return map[string]any{
		"anthropic": map[string]any{
			"indicator":   "minor",
			"description": "Minor Service Outage",
			"incidents":   []any{map[string]any{"name": "Elevated error rates on the messages API", "status": "monitoring", "impact": "minor", "updatedAt": at - 12*minMs}},
			"fetchedAt":   at - 2*minMs,
		},
		"openai": map[string]any{"indicator": "none", "description": "All Systems Operational", "incidents": []any{}, "fetchedAt": at - 2*minMs},
	}
}

// OpenrouterPrices prices ONE fictional model that has no bundled price.
func (d *Demo) OpenrouterPrices() map[string]FallbackPrice {
	return map[string]FallbackPrice{"cirrus-2-large": {In: 0.9, Out: 3.6}}
}

// ProjectOf is the project resolver stand-in (no fs): Root is always "" (JS null).
func (d *Demo) ProjectOf(cwd string) *Project {
	return &Project{Key: projectKeyOf(cwd), Name: lastSegment(cwd)}
}

// Reflog is synthetic .git/logs/HEAD text for the demo (fictional identity, no fs).
func (d *Demo) Reflog(root string) string {
	name := lastSegment(root)
	idx := 0
	for i, p := range projects {
		if p == name {
			idx = i
			break
		}
	}
	offset := int64(idx+1) * 7
	at := int64(math.Floor(d.now() / 1000))
	sha := func(salt int64) string {
		var b strings.Builder
		n := uint32(int64(d.seed) + offset*131 + salt*977)
		for i := 0; i < 40; i++ {
			n = n*1664525 + 1013904223
			b.WriteByte("0123456789abcdef"[n>>28])
		}
		return b.String()
	}
	lines := []struct {
		n   int64
		ago int64
		msg string
	}{
		{1, 26 * 60, "commit: Add pagination to orders endpoint"},
		{2, 9 * 60, "commit: Harden input validation"},
		{3, 2 * 60, "merge: Feature branch into main"},
	}
	out := make([]string, len(lines))
	for i, l := range lines {
		out[i] = sha(l.n-1) + " " + sha(l.n) + " Demo Builder <demo@example.test> " + strconv.Itoa(int(at-l.ago)) + " +0000\t" + l.msg
	}
	return strings.Join(out, "\n")
}
