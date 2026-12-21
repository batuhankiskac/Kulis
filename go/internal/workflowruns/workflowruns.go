// Package workflowruns is the bounded in-memory view of saved workflow runs driven by plan events
// (src/core/workflow-runs.js: createWorkflowRuns, derivePhases, phaseEconomics).
//
// Invariants (same as the JS reference):
//   - Observe never panics and tolerates malformed events; a non-finite ev.Ts falls back to now().
//   - Runs are keyed by sessionId + runId, bounded by maxRuns (oldest lastTs dropped first).
//   - Phases keep their order, are trimmed/clipped, deduped and capped at 50; agents are capped at 80 per run.
//   - List returns deep copies sorted newest lastTs first.
//   - Time comes only from event ts (or the injected now() when ts is missing).
//   - Phase intervals/rework and agent active durations are derived from phase starts and bounded;
//     PhaseEconomics is pure, never panics, ignores malformed usage, and leaves unknown cost null.
package workflowruns

import (
	"math"
	"sort"
	"strings"
	"unicode"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/sessusage"
)

const (
	maxPhases        = 50
	maxPhaseLen      = 120
	maxLabelLen      = 60
	maxAgentIDLen    = 60
	maxCallIDLen     = 120
	maxHarnessLen    = 40
	maxSessionIDLen  = 200
	maxAgents        = 80
	maxPhaseTimes    = 60
	maxPhaseStarts   = 200
	maxUsageRecords  = 5000
	maxTokenValue    = 1e15
	maxRetries       = 9999
	defaultMaxRuns   = 200
	maxRunIDLen      = 80
	runKeySeparator  = "\u0000"
	statusCompleted  = "completed"
	statusInProgress = "in_progress"
	statusPending    = "pending"
)

var nan = math.NaN()

func fin(n float64) bool { return !math.IsNaN(n) && !math.IsInf(n, 0) }

// nonNeg returns n when finite and >= 0, NaN otherwise (JS nonNegNum -> null).
func nonNeg(n float64) float64 {
	if fin(n) && n >= 0 {
		return n
	}
	return nan
}

func clampTokens(n float64) float64 {
	v := nonNeg(n)
	if math.IsNaN(v) {
		return 0
	}
	return math.Min(maxTokenValue, v)
}

// r9 is Math.round(n * 1e9) / 1e9.
func r9(n float64) float64 { return math.Floor(float64(n*1e9)+0.5) / 1e9 }

func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' })
}

func cleanText(v string, max int) string { return jsx.Head(jsTrim(v), max) }

func ptr(v float64) *float64 {
	if !fin(v) {
		return nil
	}
	return &v
}

func val(p *float64) float64 {
	if p == nil {
		return nan
	}
	return *p
}

func sptr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func cleanPhases(list []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, raw := range list {
		if len(out) >= maxPhases {
			break
		}
		s := cleanText(raw, maxPhaseLen)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// Agent is one workflow agent of a listed run. ID/Phase nil = JS null; ResultAt nil = no result yet.
type Agent struct {
	ID        *string  `json:"id"`
	Label     string   `json:"label"`
	Phase     *string  `json:"phase"`
	StartedAt float64  `json:"startedAt"`
	ResultAt  *float64 `json:"resultAt"`
	Active    bool     `json:"active"`
}

// TimelineRow is one phase occurrence (started) or a trailing pending declared phase.
type TimelineRow struct {
	Title         string   `json:"title"`
	Status        string   `json:"status"`
	StartedAt     *float64 `json:"startedAt"`
	EndedAt       *float64 `json:"endedAt"`
	DurationMs    *float64 `json:"durationMs"`
	PreviousPhase *string  `json:"previousPhase"`
	Rework        bool     `json:"rework,omitempty"`
	AgentCount    int      `json:"agentCount"`
	AgentMs       float64  `json:"agentMs"`
}

// PhaseStart is an API-shaped phase object ({title, startedAt}) used by PhaseEconomics when a run carries no
// PhaseTimeline (the JS fallback for runs whose `phases` are objects).
type PhaseStart struct {
	Title     string
	StartedAt *float64
}

// Run is a listed run (deep copy). Current/CallID/EndedAt nil = JS null.
type Run struct {
	Key           string             `json:"key"`
	SessionID     string             `json:"sessionId"`
	Harness       string             `json:"harness"`
	RunID         string             `json:"runId"`
	Phases        []string           `json:"phases"`
	Current       *string            `json:"current"`
	Done          bool               `json:"done"`
	CallID        *string            `json:"callId"`
	StartedAt     float64            `json:"startedAt"`
	LastTs        float64            `json:"lastTs"`
	EndedAt       *float64           `json:"endedAt"`
	PhaseTimes    map[string]float64 `json:"phaseTimes"`
	PhaseTimeline []TimelineRow      `json:"phaseTimeline"`
	ReworkCount   int                `json:"reworkCount"`
	Retries       int                `json:"retries"`
	Agents        []Agent            `json:"agents"`
	// PhaseStarts is only read by PhaseEconomics when PhaseTimeline is nil (API-shaped fallback).
	PhaseStarts []PhaseStart `json:"-"`
}

// ---- internal state -----------------------------------------------------------------------------------------

type agent struct {
	id, label, phase string // "" = null
	startedAt        float64
	resultAt         float64 // NaN = null
	active           bool
}

type phaseStart struct {
	title string
	ts    float64
	seq   float64
}

type run struct {
	key, sessionID, harness, runID string
	phases                         []string
	current                        string // "" = null
	done                           bool
	callID                         string
	startedAt, lastTs              float64
	endedAt                        float64 // NaN = null
	agents                         map[string]*agent
	agentOrder                     []string
	phaseTimes                     map[string]float64
	phaseTimeOrder                 []string
	phaseStarts                    []phaseStart
	activePhase                    string
	retries                        int
}

// Options configures New. Now nil = wall clock; MaxRuns < 1 = 200.
type Options struct {
	Now     func() float64
	MaxRuns float64
}

// Runs tracks workflow runs. Not safe for concurrent use (the app serialises ingest).
type Runs struct {
	now     func() float64
	capRuns int
	runs    map[string]*run
}

// New is createWorkflowRuns.
func New(o Options) *Runs {
	c := defaultMaxRuns
	if fin(o.MaxRuns) && o.MaxRuns >= 1 {
		c = int(math.Floor(o.MaxRuns))
	}
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	return &Runs{now: now, capRuns: c, runs: map[string]*run{}}
}

func (w *Runs) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = 0
		}
	}()
	t = w.now()
	if !fin(t) {
		return 0
	}
	return t
}

func (w *Runs) prune() {
	for len(w.runs) > w.capRuns {
		oldestKey := ""
		found := false
		oldestTs := math.Inf(1)
		for k, r := range w.runs {
			if r.lastTs < oldestTs || (r.lastTs == oldestTs && (!found || k < oldestKey)) {
				oldestTs = r.lastTs
				oldestKey = k
				found = true
			}
		}
		if !found {
			break
		}
		delete(w.runs, oldestKey)
	}
}

func (w *Runs) getRun(sessionID, harness, runID string, ts float64) *run {
	key := sessionID + runKeySeparator + runID
	r := w.runs[key]
	if r == nil {
		r = &run{key: key, sessionID: sessionID, harness: harness, runID: runID, phases: []string{},
			startedAt: ts, lastTs: ts, endedAt: nan, agents: map[string]*agent{}, phaseTimes: map[string]float64{}}
		w.runs[key] = r
		return r
	}
	if harness != "" {
		r.harness = harness
	}
	if ts < r.startedAt {
		r.startedAt = ts
	}
	if ts > r.lastTs {
		r.lastTs = ts
	}
	return r
}

// beginPhase starts or continues a phase occurrence. The same active phase refreshes its earliest ts; a new title
// opens a new occurrence.
func beginPhase(r *run, title string, ts float64) {
	if title == "" || !fin(ts) {
		return
	}
	if r.activePhase == title && len(r.phaseStarts) > 0 {
		last := &r.phaseStarts[len(r.phaseStarts)-1]
		if last.title == title && ts < last.ts {
			last.ts = ts
		}
		return
	}
	r.activePhase = title
	seq := 0.0
	if n := len(r.phaseStarts); n > 0 {
		seq = r.phaseStarts[n-1].seq + 1
	}
	r.phaseStarts = append(r.phaseStarts, phaseStart{title, ts, seq})
	if n := len(r.phaseStarts); n > maxPhaseStarts {
		r.phaseStarts = append([]phaseStart(nil), r.phaseStarts[n-maxPhaseStarts:]...)
	}
}

func recordPhaseTime(r *run, phase string, ts float64) {
	if phase == "" {
		return
	}
	if prev, ok := r.phaseTimes[phase]; ok {
		if ts < prev {
			r.phaseTimes[phase] = ts
		}
		return
	}
	if len(r.phaseTimes) >= maxPhaseTimes {
		oldestIdx := -1
		oldestTs := math.Inf(1)
		for i, k := range r.phaseTimeOrder {
			if v := r.phaseTimes[k]; v < oldestTs {
				oldestTs = v
				oldestIdx = i
			}
		}
		if oldestIdx >= 0 {
			delete(r.phaseTimes, r.phaseTimeOrder[oldestIdx])
			r.phaseTimeOrder = append(r.phaseTimeOrder[:oldestIdx], r.phaseTimeOrder[oldestIdx+1:]...)
		}
	}
	r.phaseTimes[phase] = ts
	r.phaseTimeOrder = append(r.phaseTimeOrder, phase)
}

func addAgent(r *run, agentID, label, phase string, ts float64, active bool) *agent {
	aKey := agentID
	if aKey == "" {
		aKey = label
	}
	if aKey == "" {
		return nil
	}
	ag := r.agents[aKey]
	if ag == nil {
		if len(r.agents) >= maxAgents {
			return nil
		}
		ag = &agent{id: agentID, label: label, phase: phase, startedAt: ts, resultAt: nan, active: active}
		r.agents[aKey] = ag
		r.agentOrder = append(r.agentOrder, aKey)
		return ag
	}
	if agentID != "" {
		ag.id = agentID
	}
	if label != "" {
		ag.label = label
	}
	if phase != "" {
		ag.phase = phase
	}
	if ts < ag.startedAt {
		ag.startedAt = ts
	}
	return ag
}

func (w *Runs) applyWorkflow(sessionID, harness string, ts float64, p *event.Plan) {
	runID := jsx.Head(jsTrim(p.RunID), maxRunIDLen)
	if runID == "" {
		return
	}
	r := w.getRun(sessionID, harness, runID, ts)
	if callID := cleanText(p.CallID, maxCallIDLen); callID != "" {
		r.callID = callID
	}
	if p.HasPhases || p.Phases != nil {
		r.phases = cleanPhases(p.Phases)
	}
	if j := p.Journal; j != nil {
		phase := cleanText(j.Phase, maxPhaseLen)
		label := cleanText(j.Label, maxLabelLen)
		agentID := cleanText(j.AgentID, maxAgentIDLen)
		recordPhaseTime(r, phase, ts)
		aKey := agentID
		if aKey == "" {
			aKey = label
		}
		switch j.Type {
		case "started":
			if phase != "" {
				beginPhase(r, phase, ts)
				r.current = phase
			}
			// A previously completed agent starting again is a retry: count it and start a fresh active segment.
			if aKey != "" {
				if prev := r.agents[aKey]; prev != nil && !math.IsNaN(prev.resultAt) {
					r.retries = min(maxRetries, r.retries+1)
					prev.resultAt = nan
					prev.startedAt = ts
				}
			}
			if ag := addAgent(r, agentID, label, phase, ts, true); ag != nil {
				ag.active = true
			}
		case "launched":
			if phase != "" && r.current == "" {
				r.current = phase
				beginPhase(r, phase, ts)
			}
			if aKey != "" && r.agents[aKey] == nil {
				addAgent(r, agentID, label, phase, ts, true)
			}
		case "result":
			if aKey != "" {
				if ag := addAgent(r, agentID, label, phase, ts, false); ag != nil {
					ag.resultAt = ts
					ag.active = false
				}
			}
		}
	}
	if p.Op == "finish" {
		r.done = true
		r.endedAt = ts
		for _, ag := range r.agents {
			ag.active = false
		}
	}
}

func (w *Runs) applyAgentsFinish(sessionID string, ts float64, p *event.Plan) {
	cid := cleanText(p.CallID, maxCallIDLen)
	if cid == "" {
		return
	}
	for _, r := range w.runs {
		if r.sessionID != sessionID || r.callID != cid {
			continue
		}
		r.done = true
		r.endedAt = ts
		if ts > r.lastTs {
			r.lastTs = ts
		}
		for _, ag := range r.agents {
			ag.active = false
		}
	}
}

// Observe feeds one event (only plan events with source workflow, or agents+finish, matter). Never panics.
func (w *Runs) Observe(ev *event.Event) {
	defer func() { _ = recover() }()
	if ev == nil {
		return
	}
	sessionID := cleanText(ev.SessionID, maxSessionIDLen)
	if sessionID == "" {
		return
	}
	ts := ev.Ts
	if !fin(ts) {
		ts = w.safeNow()
	}
	harness := cleanText(ev.Harness, maxHarnessLen)
	p := ev.Plan
	if p == nil {
		return
	}
	if p.Source == "workflow" {
		w.applyWorkflow(sessionID, harness, ts, p)
		w.prune()
	} else if p.Source == "agents" && p.Op == "finish" {
		w.applyAgentsFinish(sessionID, ts, p)
	}
}

func cmpStr(a, b string) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// List returns deep copies of every run, newest lastTs first (ties by key).
func (w *Runs) List() []Run {
	out := make([]Run, 0, len(w.runs))
	for _, r := range w.runs {
		agents := make([]Agent, 0, len(r.agents))
		for _, k := range r.agentOrder {
			a := r.agents[k]
			agents = append(agents, Agent{ID: sptr(a.id), Label: a.label, Phase: sptr(a.phase), StartedAt: a.startedAt,
				ResultAt: ptr(a.resultAt), Active: a.active})
		}
		sort.SliceStable(agents, func(i, j int) bool {
			x, y := agents[i], agents[j]
			if x.StartedAt != y.StartedAt {
				return x.StartedAt < y.StartedAt
			}
			if c := cmpStr(x.Label, y.Label); c != 0 {
				return c < 0
			}
			return cmpStr(deref(x.ID), deref(y.ID)) < 0
		})
		pt := make(map[string]float64, len(r.phaseTimes))
		for k, v := range r.phaseTimes {
			pt[k] = v
		}
		starts := make([]phaseStart, len(r.phaseStarts))
		copy(starts, r.phaseStarts)
		tl := assembleTimeline(starts, r.phases, r.done, r.endedAt, r.lastTs, agents)
		rework := 0
		for _, p := range tl {
			if p.Rework {
				rework++
			}
		}
		out = append(out, Run{
			Key: r.key, SessionID: r.sessionID, Harness: r.harness, RunID: r.runID,
			Phases: append([]string{}, r.phases...), Current: sptr(r.current), Done: r.done, CallID: sptr(r.callID),
			StartedAt: r.startedAt, LastTs: r.lastTs, EndedAt: ptr(r.endedAt), PhaseTimes: pt, PhaseTimeline: tl,
			ReworkCount: rework, Retries: r.retries, Agents: agents,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LastTs != out[j].LastTs {
			return out[i].LastTs > out[j].LastTs
		}
		return out[i].Key < out[j].Key
	})
	return out
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// ---- timeline -----------------------------------------------------------------------------------------------

// agentStats sums agent active time overlapping a phase interval and counts agents touching it.
func agentStats(agents []Agent, startTs, endTs float64, title string, runEndTs float64) (int, float64) {
	count := 0
	ms := 0.0
	phaseEnd := startTs
	if fin(endTs) {
		phaseEnd = endTs
	}
	globalEnd := phaseEnd
	if fin(runEndTs) {
		globalEnd = runEndTs
	}
	for _, ag := range agents {
		if !fin(ag.StartedAt) {
			continue
		}
		agStart := ag.StartedAt
		agEnd := math.Max(agStart, globalEnd)
		if ra := val(ag.ResultAt); fin(ra) {
			agEnd = math.Max(agStart, ra)
		}
		overlap := math.Max(0, math.Min(agEnd, phaseEnd)-math.Max(agStart, startTs))
		assigned := ag.Phase != nil && *ag.Phase == title && agStart >= startTs && agStart <= phaseEnd
		if overlap > 0 || assigned {
			count++
			ms += overlap
		}
	}
	return count, ms
}

// assembleTimeline builds display/economics phase rows from ordered phase starts and declared phase titles.
// Pending (never started) declared phases trail the started occurrences with null times.
func assembleTimeline(starts []phaseStart, declared []string, done bool, endedAt, lastTs float64, agents []Agent) []TimelineRow {
	type st struct {
		title   string
		ts, seq float64
	}
	sorted := make([]st, 0, len(starts))
	for i, s := range starts {
		if s.title == "" || !fin(s.ts) {
			continue
		}
		t := cleanText(s.title, maxPhaseLen)
		if t == "" {
			continue
		}
		seq := s.seq
		if !fin(seq) {
			seq = float64(i)
		}
		sorted = append(sorted, st{t, s.ts, seq})
	}
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].ts != sorted[j].ts {
			return sorted[i].ts < sorted[j].ts
		}
		return sorted[i].seq < sorted[j].seq
	})
	doneFlag := done || fin(endedAt)
	hardEnd := nan
	if doneFlag {
		if fin(endedAt) {
			hardEnd = endedAt
		} else if fin(lastTs) {
			hardEnd = lastTs
		}
	}
	endTs := hardEnd
	if !fin(endTs) && fin(lastTs) {
		endTs = lastTs
	}

	rows := []TimelineRow{}
	seen := map[string]bool{}
	var prevTitle *string
	for i, s := range sorted {
		isLast := i == len(sorted)-1
		nextTs := nan
		if !isLast {
			nextTs = sorted[i+1].ts
		}
		durEnd, ended := nextTs, nextTs
		if isLast {
			durEnd, ended = endTs, hardEnd
		}
		dur := nan
		if fin(durEnd) {
			dur = math.Max(0, durEnd-s.ts)
		}
		status := statusCompleted
		if isLast && !doneFlag {
			status = statusInProgress
		}
		ac, am := agentStats(agents, s.ts, durEnd, s.title, endTs)
		rows = append(rows, TimelineRow{Title: s.title, Status: status, StartedAt: ptr(s.ts), EndedAt: ptr(ended),
			DurationMs: ptr(dur), PreviousPhase: prevTitle, Rework: seen[s.title], AgentCount: ac, AgentMs: am})
		seen[s.title] = true
		t := s.title
		prevTitle = &t
	}
	pendingSeen := map[string]bool{}
	for _, raw := range declared {
		if len(rows) >= maxPhases+maxPhaseStarts {
			break // bounded even for hostile declared lists
		}
		title := cleanText(raw, maxPhaseLen)
		if title == "" || seen[title] || pendingSeen[title] {
			continue
		}
		pendingSeen[title] = true
		rows = append(rows, TimelineRow{Title: title, Status: statusPending, PreviousPhase: prevTitle})
		t := title
		prevTitle = &t
	}
	return rows
}

// phaseTimelineFor reconstructs timeline rows from a run (PhaseTimeline when present, else phases + times).
func phaseTimelineFor(r *Run) []TimelineRow {
	if r.PhaseTimeline != nil {
		return append([]TimelineRow(nil), r.PhaseTimeline...)
	}
	declared := []string{}
	starts := []phaseStart{}
	order := 0.0
	if len(r.PhaseStarts) > 0 {
		for _, p := range r.PhaseStarts {
			t := cleanText(p.Title, maxPhaseLen)
			if t != "" {
				declared = append(declared, t)
				if v := val(p.StartedAt); fin(v) {
					starts = append(starts, phaseStart{t, v, order})
					order++
				}
			}
			if len(declared) > maxPhases {
				break
			}
		}
	} else {
		for _, p := range r.Phases {
			if t := cleanText(p, maxPhaseLen); t != "" {
				declared = append(declared, t)
			}
			if len(declared) > maxPhases {
				break
			}
		}
	}
	if len(starts) == 0 && r.PhaseTimes != nil {
		for _, title := range declared {
			if t, ok := r.PhaseTimes[title]; ok && fin(t) {
				starts = append(starts, phaseStart{title, t, order})
				order++
			}
		}
	}
	return assembleTimeline(starts, declared, r.Done, val(r.EndedAt), r.LastTs, r.Agents)
}

// DerivePhases returns the display phase rows [{title, status, startedAt}] of a run (JS derivePhases).
// The caller passes the run with the effective Done flag (app.js: {...r, done}).
func DerivePhases(r *Run) (out []any) {
	defer func() {
		if recover() != nil {
			out = []any{}
		}
	}()
	out = []any{}
	if r == nil {
		return out
	}
	phases := []string{}
	seen := map[string]bool{}
	for _, raw := range r.Phases {
		s := cleanText(raw, maxPhaseLen)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		phases = append(phases, s)
	}
	if len(phases) == 0 {
		return out
	}
	timeOf := func(title string) any {
		if v, ok := r.PhaseTimes[title]; ok && fin(v) {
			return v
		}
		return nil
	}
	if r.Done {
		for _, t := range phases {
			out = append(out, map[string]any{"title": t, "status": statusCompleted, "startedAt": timeOf(t)})
		}
		return out
	}
	idx := -1
	if r.Current != nil {
		for i, t := range phases {
			if t == *r.Current {
				idx = i
				break
			}
		}
	}
	for i, t := range phases {
		status := statusPending
		if idx >= 0 {
			if i < idx {
				status = statusCompleted
			} else if i == idx {
				status = statusInProgress
			}
		}
		var started any
		if status != statusPending {
			started = timeOf(t)
		}
		out = append(out, map[string]any{"title": t, "status": status, "startedAt": started})
	}
	return out
}

// ---- economics ----------------------------------------------------------------------------------------------

func normalizeTokens(t sessusage.Tokens) float64 {
	sum := 0.0
	for _, v := range []float64{t.In, t.Out, t.CacheRead, t.CacheWrite} {
		if fin(v) {
			sum += clampTokens(v)
		}
	}
	return math.Min(maxTokenValue, sum)
}

func emptyEconomics() map[string]any {
	return map[string]any{"phases": []any{}, "totalDurationMs": 0.0}
}

func nullable(v float64) any {
	if fin(v) {
		return v
	}
	return nil
}

// PhaseEconomics is the pure per-phase duration/cost split of one run plus its session usage rows
// (JS phaseEconomics). Usage before the run start or the first phase start is ignored; usage inside
// [phase start, next phase start) belongs to that phase; usage after the last phase start belongs to the last
// phase up to the run's hard end (explicit endedAt/done). Unknown costs stay null (never a fake $0).
// View: {phases: [{title, startedAt, endedAt, durationMs, apiEquivalentUsd, billedUsd, calls, tokensTotal,
// pricedCalls, unpricedCalls, agents}], totalDurationMs}.
func PhaseEconomics(r *Run, usage []sessusage.Row) (res map[string]any) {
	defer func() {
		if recover() != nil {
			res = emptyEconomics()
		}
	}()
	if r == nil {
		return emptyEconomics()
	}
	type entry struct {
		title                        string
		startedAt, endedAt, duration float64
		agents, i                    int
	}
	entries := []entry{}
	for i, e := range phaseTimelineFor(r) {
		s := val(e.StartedAt)
		if !fin(s) {
			continue
		}
		entries = append(entries, entry{cleanText(e.Title, maxPhaseLen), s, nonNeg(val(e.EndedAt)), nonNeg(val(e.DurationMs)), e.AgentCount, i})
	}
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].startedAt != entries[j].startedAt {
			return entries[i].startedAt < entries[j].startedAt
		}
		return entries[i].i < entries[j].i
	})
	if len(entries) == 0 {
		return emptyEconomics()
	}
	last := len(entries) - 1
	runEnded := val(r.EndedAt)
	doneFlag := r.Done || fin(runEnded)
	lastExplicitEnd := entries[last].endedAt // NaN when absent
	hardEnd := nan
	if doneFlag {
		switch {
		case fin(runEnded):
			hardEnd = runEnded
		case fin(lastExplicitEnd):
			hardEnd = lastExplicitEnd
		case fin(r.LastTs):
			hardEnd = r.LastTs
		}
	} else {
		hardEnd = lastExplicitEnd
	}
	endTs := hardEnd
	if !fin(endTs) && fin(r.LastTs) {
		endTs = r.LastTs
	}
	runStart := r.StartedAt
	firstStart := entries[0].startedAt

	bounds := make([]float64, len(entries))
	for i, e := range entries {
		switch {
		case i < last:
			bounds[i] = math.Max(e.startedAt, entries[i+1].startedAt)
		case fin(e.endedAt):
			bounds[i] = math.Max(e.startedAt, e.endedAt)
		case fin(endTs):
			bounds[i] = math.Max(e.startedAt, endTs)
		default:
			bounds[i] = nan
		}
	}

	type accT struct {
		apiSum, billedSum, tokens    float64
		apiKnown, billedKnown, calls int
		pricedCalls, unpricedCalls   int
	}
	acc := make([]accT, len(entries))
	limit := min(len(usage), maxUsageRecords)
	for u := 0; u < limit; u++ {
		rec := &usage[u]
		ts := rec.Ts
		if !fin(ts) {
			continue
		}
		if fin(runStart) && ts < runStart {
			continue
		}
		if ts < firstStart {
			continue
		}
		if fin(hardEnd) && ts > hardEnd {
			continue
		}
		// Last phase index with startedAt <= ts (ties pick the later-starting phase).
		lo, hi, idx := 0, last, -1
		for lo <= hi {
			mid := (lo + hi) >> 1
			if entries[mid].startedAt <= ts {
				idx = mid
				lo = mid + 1
			} else {
				hi = mid - 1
			}
		}
		if idx < 0 {
			continue
		}
		a := &acc[idx]
		a.calls++
		a.tokens = math.Min(maxTokenValue, a.tokens+normalizeTokens(rec.Tokens))
		unpriced := rec.Basis != nil && *rec.Basis == "unpriced"
		api, billed := nan, nan
		if !unpriced {
			api = nonNeg(val(rec.ApiEquivalentUsd))
			billed = nonNeg(val(rec.BilledUsd))
		}
		if fin(api) {
			a.apiKnown++
			a.apiSum = math.Min(1e15, a.apiSum+api)
		}
		if fin(billed) {
			a.billedKnown++
			a.billedSum = math.Min(1e15, a.billedSum+billed)
		}
		if fin(api) || fin(billed) {
			a.pricedCalls++
		} else {
			a.unpricedCalls++
		}
	}

	phasesOut := make([]any, 0, len(entries))
	total := 0.0
	for i, e := range entries {
		boundary := bounds[i]
		dur := e.duration
		if fin(boundary) {
			dur = math.Max(0, boundary-e.startedAt)
		}
		if fin(dur) {
			total += dur
		}
		var endedAt float64
		if i == last {
			endedAt = e.endedAt
			if !fin(endedAt) {
				endedAt = hardEnd
			}
		} else {
			endedAt = boundary
		}
		a := acc[i]
		var api, billed any
		if a.apiKnown > 0 {
			api = r9(a.apiSum)
		}
		if a.billedKnown > 0 {
			billed = r9(a.billedSum)
		}
		phasesOut = append(phasesOut, map[string]any{
			"title": e.title, "startedAt": e.startedAt, "endedAt": nullable(endedAt), "durationMs": nullable(dur),
			"apiEquivalentUsd": api, "billedUsd": billed, "calls": a.calls, "tokensTotal": a.tokens,
			"pricedCalls": a.pricedCalls, "unpricedCalls": a.unpricedCalls, "agents": max(0, e.agents),
		})
	}
	return map[string]any{"phases": phasesOut, "totalDurationMs": total}
}
