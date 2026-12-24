// Package stats: incremental usage statistics (windows, breakdowns, heat map, streaks,
// records), model cells (compare / provider health), project cells (cost per repo and branch), the activity heat
// map and daily trend feeds, and the persisted archive (the `stats` section of history.json).
//
// Invariants:
//   - AddUsage is idempotent per key (replace semantics); hour buckets, model cells and project cells are
//     maintained by adding the new record and subtracting the old one.
//   - Days and hours are LOCAL, at the UTC offset of each call's own time (package calendar).
//   - Archive merge: for every (local day, harness) exactly one source (archive or live) is used.
//
// Memory: aggregation state is compact structs keyed by small comparable structs; label strings are interned so
// thousands of records share one copy of each harness/provider/model/project name. JS Map iteration order is kept
// (omap) because tie-breaks in the views depend on it.
//
// A Stats is safe for concurrent use (one mutex). Returned views are read-only for callers.
package stats

import (
	"math"
	"strconv"
	"sync"

	"kulis/internal/calendar"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/perf"
)

const (
	activityTop        = 12
	projectIdleGap     = 5 * 60000.0
	maxLastUsage       = 20000
	modelCellsPerDay   = 64
	projectCellsPerDay = 64
	internMax          = 200000
)

// Options configures New.
type Options struct {
	Now         func() float64 // epoch ms; default: wall clock
	TzOffsetMin *float64       // a fixed local offset in minutes (east positive); default: the system's time zone
}

// Usage is one priced model call (the record the app hands to AddUsage).
type Usage struct {
	Key              string // "" = none (a unique synthetic key is used)
	Ts               float64
	Harness          string // "" = 'unknown'
	Provider         string // "" = 'unknown'
	Model            string // "" = 'unknown'
	Project          string // kept as given ('' included: callers pass '' for "no project")
	SessionID        string
	Tokens           event.Tokens
	ApiEquivalentUsd *float64
	BilledUsd        *float64
	DurationMs       *float64
	TtftMs           *float64
	SpeedBasis       string
	StopReason       string
	ErrorStatus      *int
	ErrorText        string
	CacheSavedUsd    *float64
	ProjectKey       string // "" = not given
	ProjectName      string
	Branch           string
}

// SessionInfo is a session summary (stats.upsertSession). Times are epoch ms, NaN = unknown. ParentID "" = root.
// Project nil = null (records show it as given, ” included).
type SessionInfo struct {
	ID             string
	Harness        string
	ParentID       string
	StartedAt      float64
	LastActivityAt float64
	Project        *string
}

type bkey struct {
	day                               int32
	hour                              int8
	harness, provider, model, project string
}

type bucket struct {
	day                                                int32
	hour                                               int8
	hasPriced                                          bool // archives written before the count existed lack it
	harness, provider, model, project                  string
	in, out, cacheRead, cacheWrite, api, billed, calls float64
	priced                                             float64
}

func (b *bucket) tok() float64 { return b.in + b.out + b.cacheRead + b.cacheWrite }

const (
	basisNone uint8 = iota
	basisMeasured
	basisEstimated
)

type callErr struct {
	kind      string
	status    int
	hasStatus bool
	text      string // "" = null
}

type callRec struct {
	key                                         string
	ts                                          float64
	day                                         int32
	hour                                        int8
	basis                                       uint8
	tpsBin, ttftBin, prefillBin                 int8 // -1 = null
	hasAPIEq, hasCacheSaved                     bool
	*labels                                     // shared (interned) label tuple
	*plabels                                    // shared project tuple
	in, out, cacheRead, cacheWrite, api, billed float64
	cacheSaved                                  float64
	sessionID                                   string
	err                                         *callErr
}

// labels and plabels are interned tuples: one copy per distinct combination, shared by every call record.
type labels struct{ harness, provider, model, project string }

type plabels struct{ projectKey, projectName, branch string }

type mkey struct {
	day                      int32
	harness, provider, model string
}

type mcell struct {
	day                                         int32
	harness, provider, model                    string
	calls, errors                               float64
	byKind, byStatus                            map[string]float64
	lastErrorTs                                 float64
	lastErrorText                               string
	in, out, cacheRead, cacheWrite, api, billed float64
	cacheSaved, pricedCalls, apiPricedCalls     float64
	measuredCalls, estimatedCalls               float64
	hM, hE, hT, hP                              perf.Hist
}

type pkey struct {
	day                 int32
	harness, pk, branch string
}

type pcell struct {
	day                                                    int32
	harness, pk, name, branch                              string
	tokens, api, priced, unpriced, calls, activeMs, lastTs float64
	sc                                                     map[string]int32 // live: session -> calls; nil for archived cells
	sessN                                                  float64
}

type sessRec struct {
	id, harness, parentID     string
	project                   *string
	startedAt, lastActivityAt float64
}

type akey struct {
	day     int32
	harness string
}

type archCell struct {
	day                          int32
	harness                      string
	calls, tokens, roots, agents float64
	buckets                      []*bucket
	models                       []*mcell
	projects                     []*pcell
}

type countCell struct {
	day                          int32
	harness                      string
	roots, agents, calls, tokens float64
}

type effData struct {
	version             int64
	buckets             []*bucket
	counts              *ordmap.Map[akey, *countCell]
	undRoots, undAgents float64
	models              []*mcell
	projects            []*pcell
}

// Stats is the incremental statistics state (createStats).
type Stats struct {
	mu  sync.Mutex
	now func() float64
	tz  calendar.Zone

	intern  map[string]string
	lintern map[labels]*labels
	pintern map[plabels]*plabels

	buckets         *ordmap.Map[bkey, *bucket]
	mcells          *ordmap.Map[mkey, *mcell]
	calls           *ordmap.Map[string, *callRec]
	callsOf         map[string]int // session -> its number of calls
	sessions        *ordmap.Map[string, *sessRec]
	pcells          *ordmap.Map[pkey, *pcell]
	lastUsageTs     *ordmap.Map[string, float64]
	activeBySession *ordmap.Map[string, *ordmap.Map[pkey, float64]]
	staleErr        map[mkey]struct{}
	lastDirty       map[pkey]struct{}

	archive        *ordmap.Map[akey, *archCell]
	archiveRecords map[string]any

	anon    int64
	version int64
	eff     *effData
	der     *derived
	memo    struct {
		ok      bool
		version int64
		today   int64
		value   map[string]any
	}
}

// New creates an empty Stats.
func New(opts Options) *Stats {
	now := opts.Now
	if now == nil {
		now = jsx.NowMs
	}
	var tz calendar.Zone
	if opts.TzOffsetMin != nil && jsx.IsFinite(*opts.TzOffsetMin) {
		tz = calendar.Fixed(*opts.TzOffsetMin)
	}
	return &Stats{
		now: now, tz: tz,
		intern:          map[string]string{},
		lintern:         map[labels]*labels{},
		pintern:         map[plabels]*plabels{},
		buckets:         &ordmap.Map[bkey, *bucket]{},
		mcells:          &ordmap.Map[mkey, *mcell]{},
		calls:           &ordmap.Map[string, *callRec]{},
		callsOf:         map[string]int{},
		sessions:        &ordmap.Map[string, *sessRec]{},
		pcells:          &ordmap.Map[pkey, *pcell]{},
		lastUsageTs:     &ordmap.Map[string, float64]{},
		activeBySession: &ordmap.Map[string, *ordmap.Map[pkey, float64]]{},
		staleErr:        map[mkey]struct{}{},
		lastDirty:       map[pkey]struct{}{},
		archive:         &ordmap.Map[akey, *archCell]{},
		archiveRecords:  map[string]any{},
	}
}

// in returns the shared copy of a label string (bounded: past internMax distinct labels, strings are not shared).
func (s *Stats) in(v string) string {
	if c, ok := s.intern[v]; ok {
		return c
	}
	if len(s.intern) < internMax {
		s.intern[v] = v
	}
	return v
}

func (s *Stats) labelsOf(l labels) *labels {
	if p, ok := s.lintern[l]; ok {
		return p
	}
	p := &l
	if len(s.lintern) < internMax {
		s.lintern[l] = p
	}
	return p
}

func (s *Stats) plabelsOf(l plabels) *plabels {
	if p, ok := s.pintern[l]; ok {
		return p
	}
	p := &l
	if len(s.pintern) < internMax {
		s.pintern[l] = p
	}
	return p
}

func clampDay(f float64) int64 {
	// Days outside the JS Date range (|ms| > 8.64e15) cannot be labelled; keep the arithmetic in range.
	if f > 2e8 {
		return 2e8
	}
	if f < -2e8 {
		return -2e8
	}
	return int64(f)
}

// when returns the local day and hour of ts.
func (s *Stats) when(ts float64) (day int64, hour int8) {
	wall := s.tz.WallMs(ts)
	hour = int8(math.Floor(math.Mod(math.Mod(wall, calendar.DayMs)+calendar.DayMs, calendar.DayMs) / calendar.HourMs))
	return clampDay(math.Floor(wall / calendar.DayMs)), hour
}

func (s *Stats) dayOf(ts float64) int64 {
	day, _ := s.when(ts)
	return day
}

func (s *Stats) at(at float64) float64 {
	if math.IsNaN(at) {
		return s.now()
	}
	return at
}

// ---------------------------------------------------------------- buckets and cells

func (s *Stats) bucketAdd(r *callRec, sign float64) {
	k := bkey{r.day, r.hour, r.harness, r.provider, r.model, r.project}
	b, ok := s.buckets.Get(k)
	if !ok {
		b = &bucket{day: r.day, hour: r.hour, harness: r.harness, provider: r.provider, model: r.model, project: r.project, hasPriced: true}
		s.buckets.Set(k, b)
	}
	b.in += float64(sign * r.in)
	b.out += float64(sign * r.out)
	b.cacheRead += float64(sign * r.cacheRead)
	b.cacheWrite += float64(sign * r.cacheWrite)
	b.api += float64(sign * r.api)
	b.billed += float64(sign * r.billed)
	b.calls += sign
	if r.hasAPIEq {
		b.priced += sign
	}
	if b.calls <= 0 {
		s.buckets.Delete(k)
	}
}

func cellKeyOf(r *callRec) mkey { return mkey{r.day, r.harness, r.provider, r.model} }

func bump(m *map[string]float64, k string, d float64) {
	if *m == nil {
		*m = map[string]float64{}
	}
	n := (*m)[k] + d
	if n > 0 {
		(*m)[k] = n
	} else {
		delete(*m, k)
	}
}

func histBump(h *perf.Hist, bin int8, sign float64) {
	if *h == nil {
		*h = perf.Hist{}
	}
	perf.HistAddBin(*h, int(bin), int64(sign))
}

func (s *Stats) cellAdd(r *callRec, sign float64) {
	ck := cellKeyOf(r)
	c, ok := s.mcells.Get(ck)
	if !ok {
		c = &mcell{day: r.day, harness: r.harness, provider: r.provider, model: r.model}
		s.mcells.Set(ck, c)
	}
	c.calls += sign
	c.in += float64(sign * r.in)
	c.out += float64(sign * r.out)
	c.cacheRead += float64(sign * r.cacheRead)
	c.cacheWrite += float64(sign * r.cacheWrite)
	c.api += float64(sign * r.api)
	c.billed += float64(sign * r.billed)
	if r.hasAPIEq {
		c.apiPricedCalls += sign
	}
	if r.hasCacheSaved {
		c.cacheSaved += float64(sign * r.cacheSaved)
		c.pricedCalls += sign
	}
	if r.err != nil {
		c.errors += sign
		bump(&c.byKind, r.err.kind, sign)
		if r.err.hasStatus {
			bump(&c.byStatus, strconv.Itoa(r.err.status), sign)
		}
		if sign > 0 && r.ts >= c.lastErrorTs {
			c.lastErrorTs = r.ts
			c.lastErrorText = r.err.text
		}
	}
	if r.tpsBin >= 0 {
		if r.basis == basisMeasured {
			c.measuredCalls += sign
			histBump(&c.hM, r.tpsBin, sign)
		} else {
			c.estimatedCalls += sign
			histBump(&c.hE, r.tpsBin, sign)
		}
	}
	if r.ttftBin >= 0 {
		histBump(&c.hT, r.ttftBin, sign)
	}
	if r.prefillBin >= 0 {
		histBump(&c.hP, r.prefillBin, sign)
	}
	if c.calls <= 0 {
		s.mcells.Delete(ck)
	}
}

func (s *Stats) recomputeLastError(ck mkey) {
	if s.mcells.Has(ck) {
		s.staleErr[ck] = struct{}{}
	}
}

func (s *Stats) settleLastErrors() {
	if len(s.staleErr) == 0 {
		return
	}
	todo := map[mkey]*mcell{}
	for ck := range s.staleErr {
		c, ok := s.mcells.Get(ck)
		if !ok {
			continue
		}
		c.lastErrorTs = 0
		c.lastErrorText = ""
		if c.errors > 0 {
			todo[ck] = c
		}
	}
	clear(s.staleErr)
	if len(todo) == 0 {
		return
	}
	for _, r := range s.calls.All() {
		if r.err == nil {
			continue
		}
		if c, ok := todo[cellKeyOf(r)]; ok && r.ts >= c.lastErrorTs {
			c.lastErrorTs = r.ts
			c.lastErrorText = r.err.text
		}
	}
}

func pcKeyOf(r *callRec) pkey { return pkey{r.day, r.harness, r.projectKey, r.branch} }

func (s *Stats) settleProjects() {
	if len(s.lastDirty) == 0 {
		return
	}
	fresh := map[pkey]float64{}
	for _, r := range s.calls.All() {
		if r.projectKey == "" {
			continue
		}
		k := pcKeyOf(r)
		if _, ok := s.lastDirty[k]; ok && r.ts > fresh[k] {
			fresh[k] = r.ts
		}
	}
	for k := range s.lastDirty {
		if c, ok := s.pcells.Get(k); ok {
			c.lastTs = fresh[k]
		}
	}
	clear(s.lastDirty)
}

// projectAdd: `by` is the record replacing r (same key), when removing.
func (s *Stats) projectAdd(r *callRec, sign float64, by *callRec) {
	if r.projectKey == "" {
		return
	}
	ck := pcKeyOf(r)
	c, ok := s.pcells.Get(ck)
	if !ok {
		c = &pcell{day: r.day, harness: r.harness, pk: r.projectKey, name: r.projectName, branch: r.branch, sc: map[string]int32{}}
		s.pcells.Set(ck, c)
	}
	c.calls += sign
	c.tokens += float64(sign * (r.in + r.out + r.cacheRead + r.cacheWrite))
	c.api += float64(sign * r.api)
	if r.hasAPIEq {
		c.priced += sign
	} else {
		c.unpriced += sign
	}
	if sign > 0 {
		if r.ts > c.lastTs {
			c.lastTs = r.ts
		}
		if r.sessionID != "" {
			c.sc[r.sessionID]++
		}
	} else {
		if n, ok := c.sc[r.sessionID]; r.sessionID != "" && ok {
			if n-1 > 0 {
				c.sc[r.sessionID] = n - 1
			} else {
				delete(c.sc, r.sessionID)
			}
		}
		kept := by != nil && pcKeyOf(by) == ck && by.ts >= r.ts
		if !kept && r.ts >= c.lastTs && c.calls > 0 {
			s.lastDirty[ck] = struct{}{}
		}
	}
	if c.calls <= 0 {
		s.pcells.Delete(ck)
		delete(s.lastDirty, ck)
	}
}

// projectActive credits the gap since the session's previous usage event (once per new key).
func (s *Stats) projectActive(r *callRec) {
	if r.projectKey == "" || r.sessionID == "" {
		return
	}
	prev, had := s.lastUsageTs.Get(r.sessionID)
	if !had || r.ts > prev {
		s.lastUsageTs.Delete(r.sessionID)
		s.lastUsageTs.Set(r.sessionID, r.ts)
		if s.lastUsageTs.Len() > maxLastUsage {
			if k, ok := s.lastUsageTs.Oldest(); ok {
				s.lastUsageTs.Delete(k)
			}
		}
	}
	if !had || r.ts <= prev {
		return
	}
	gap := r.ts - prev
	if gap > projectIdleGap {
		return
	}
	ck := pcKeyOf(r)
	c, ok := s.pcells.Get(ck)
	if !ok {
		return
	}
	c.activeMs += gap
	parts, ok := s.activeBySession.Get(r.sessionID)
	if !ok {
		if s.activeBySession.Len() >= maxLastUsage {
			if k, ok := s.activeBySession.Oldest(); ok {
				s.activeBySession.Delete(k)
			}
		}
		parts = &ordmap.Map[pkey, float64]{}
		s.activeBySession.Set(r.sessionID, parts)
	}
	v, _ := parts.Get(ck)
	parts.Set(ck, v+gap)
}

// ---------------------------------------------------------------- public mutators

func finitePtr(p *float64) (float64, bool) {
	if p == nil || !jsx.IsFinite(*p) {
		return 0, false
	}
	return *p, true
}

func orUnknown(v string) string {
	if v == "" {
		return "unknown"
	}
	return v
}

// AddUsage adds (or replaces, by Key) one call.
func (s *Stats) AddUsage(u Usage) {
	if !jsx.IsFinite(u.Ts) || math.Abs(u.Ts) > calendar.MaxMs {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := u.Key
	if key == "" {
		key = "anon:" + strconv.FormatInt(s.anon, 10)
		s.anon++
	}
	t := u.Tokens
	day, hour := s.when(u.Ts)
	r := &callRec{
		key: key, ts: u.Ts, day: int32(day), hour: hour,
		labels: s.labelsOf(labels{s.in(orUnknown(u.Harness)), s.in(orUnknown(u.Provider)), s.in(orUnknown(u.Model)), s.in(u.Project)}),
		in:     pos(float64(t.In)), out: pos(float64(t.Out)), cacheRead: pos(float64(t.CacheRead)), cacheWrite: pos(float64(t.CacheWrite)),
		sessionID: u.SessionID,
		tpsBin:    -1, ttftBin: -1, prefillBin: -1,
	}
	if v, ok := finitePtr(u.ApiEquivalentUsd); ok {
		r.api, r.hasAPIEq = v, true
	}
	if v, ok := finitePtr(u.BilledUsd); ok {
		r.billed = v
	}
	if v, ok := finitePtr(u.CacheSavedUsd); ok {
		r.cacheSaved, r.hasCacheSaved = v, true
	}
	pl := plabels{branch: "(unknown)"}
	if u.ProjectKey != "" {
		pl.projectKey = s.in(jsx.Head(u.ProjectKey, 200))
	}
	if u.ProjectName != "" {
		pl.projectName = s.in(jsx.Head(u.ProjectName, 200))
	}
	if u.Branch != "" {
		pl.branch = s.in(jsx.Head(u.Branch, 200))
	}
	if pl.projectKey != "" && pl.projectName == "" {
		pl.projectName = pl.projectKey
	}
	r.plabels = s.plabelsOf(pl)
	if sp := perf.CallSpeed(perf.SpeedInput{In: t.In, Out: t.Out, DurationMs: u.DurationMs, TtftMs: u.TtftMs, SpeedBasis: u.SpeedBasis, StopReason: u.StopReason, ErrorStatus: u.ErrorStatus}); sp != nil {
		if sp.Basis == "measured" {
			r.basis = basisMeasured
		} else {
			r.basis = basisEstimated
		}
		r.tpsBin = int8(perf.BinOf("tps", sp.Tps))
		if sp.TtftMs != nil {
			r.ttftBin = int8(perf.BinOf("ttft", *sp.TtftMs))
		}
		if sp.PrefillTps != nil {
			r.prefillBin = int8(perf.BinOf("tps", *sp.PrefillTps))
		}
	}
	if ce := perf.ClassifyError(u.StopReason, u.ErrorStatus, u.ErrorText); ce != nil {
		e := &callErr{kind: ce.Kind, text: perf.SanitizeError(u.ErrorText, u.ErrorStatus)}
		if ce.Status != nil {
			e.status, e.hasStatus = *ce.Status, true
		}
		r.err = e
	}
	old, hadOld := s.calls.Get(key)
	if hadOld {
		s.uncount(old.sessionID)
		s.bucketAdd(old, -1)
		s.cellAdd(old, -1)
	}
	s.calls.Set(key, r)
	s.callsOf[r.sessionID]++
	s.bucketAdd(r, 1)
	s.cellAdd(r, 1)
	// Add before removing the old record so a same-cell re-add keeps its activeMs and session set.
	s.projectAdd(r, 1, nil)
	if hadOld {
		s.projectAdd(old, -1, r)
	} else {
		s.projectActive(r)
	}
	if hadOld && old.err != nil {
		s.recomputeLastError(cellKeyOf(old))
	}
	s.version++
}

func (s *Stats) uncount(sessionID string) {
	if s.callsOf[sessionID]--; s.callsOf[sessionID] <= 0 {
		delete(s.callsOf, sessionID)
	}
}

// UpsertSession records or replaces a session summary.
func (s *Stats) UpsertSession(x SessionInfo) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var project *string
	if x.Project != nil {
		p := s.in(*x.Project)
		project = &p
	}
	s.sessions.Set(x.ID, &sessRec{id: x.ID, harness: s.in(x.Harness), parentID: x.ParentID, project: project, startedAt: x.StartedAt, lastActivityAt: x.LastActivityAt})
	s.version++
}

// ForgetSession removes all live usage and session accounting for one session.
func (s *Stats) ForgetSession(id string) {
	if id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	var drop []*callRec
	if s.callsOf[id] > 0 { // most sessions the app forgets were never counted: no walk over every call for them
		for _, r := range s.calls.All() {
			if r.sessionID == id {
				drop = append(drop, r)
			}
		}
	}
	for _, r := range drop {
		s.bucketAdd(r, -1)
		s.cellAdd(r, -1)
		if r.err != nil {
			s.recomputeLastError(cellKeyOf(r))
		}
		s.projectAdd(r, -1, nil)
		s.calls.Delete(r.key)
		s.uncount(id)
		changed = true
	}
	if parts, ok := s.activeBySession.Get(id); ok {
		for ck, ms := range parts.All() {
			if c, ok := s.pcells.Get(ck); ok {
				c.activeMs = math.Max(0, c.activeMs-ms)
			}
		}
		s.activeBySession.Delete(id)
		changed = true
	}
	if s.sessions.Delete(id) {
		changed = true
	}
	if s.lastUsageTs.Delete(id) {
		changed = true
	}
	if !changed {
		return
	}
	s.settleLastErrors()
	s.settleProjects()
	s.version++
}

// ---------------------------------------------------------------- effective data (archive merge)

func startOf(x *sessRec) float64 {
	if jsx.IsFinite(x.startedAt) {
		return x.startedAt
	}
	return x.lastActivityAt
}

func (s *Stats) effective() *effData {
	if s.eff != nil && s.eff.version == s.version {
		return s.eff
	}
	live := &ordmap.Map[akey, *countCell]{}
	cell := func(day int32, harness string) *countCell {
		k := akey{day, harness}
		c, ok := live.Get(k)
		if !ok {
			c = &countCell{day: day, harness: harness}
			live.Set(k, c)
		}
		return c
	}
	for _, b := range s.buckets.All() {
		c := cell(b.day, b.harness)
		c.calls += b.calls
		c.tokens += b.tok()
	}
	var undRoots, undAgents float64
	for _, x := range s.sessions.All() {
		st := startOf(x)
		if !jsx.IsFinite(st) {
			undAgents++
			if x.parentID == "" {
				undRoots++
			}
			continue
		}
		c := cell(int32(s.dayOf(st)), orUnknown(x.harness))
		c.agents++
		if x.parentID == "" {
			c.roots++
		}
	}
	richer := func(a *archCell, l *countCell) bool {
		if a.calls != l.calls {
			return a.calls > l.calls
		}
		if a.tokens != l.tokens {
			return a.tokens > l.tokens
		}
		return a.agents > l.agents
	}
	fromArchive := &ordmap.Map[akey, *archCell]{}
	for k, a := range s.archive.All() {
		if l, ok := live.Get(k); !ok || richer(a, l) {
			fromArchive.Set(k, a)
		}
	}
	eff := &effData{version: s.version, counts: &ordmap.Map[akey, *countCell]{}, undRoots: undRoots, undAgents: undAgents}
	eff.buckets = make([]*bucket, 0, s.buckets.Len())
	for _, b := range s.buckets.All() {
		if !fromArchive.Has(akey{b.day, b.harness}) {
			eff.buckets = append(eff.buckets, b)
		}
	}
	for k, c := range live.All() {
		if !fromArchive.Has(k) {
			eff.counts.Set(k, c)
		}
	}
	for k, a := range fromArchive.All() {
		eff.buckets = append(eff.buckets, a.buckets...)
		eff.counts.Set(k, &countCell{day: a.day, harness: a.harness, roots: a.roots, agents: a.agents, calls: a.calls, tokens: a.tokens})
	}
	s.settleLastErrors()
	// A richer archive day replaces the live model/project cells only when it has such cells: an archive written
	// without those sections (older release) would otherwise blank the day in Projects and Compare.
	for _, c := range s.mcells.All() {
		if a, ok := fromArchive.Get(akey{c.day, c.harness}); !ok || len(a.models) == 0 {
			eff.models = append(eff.models, c)
		}
	}
	for _, a := range fromArchive.All() {
		eff.models = append(eff.models, a.models...)
	}
	for _, c := range s.pcells.All() {
		if a, ok := fromArchive.Get(akey{c.day, c.harness}); !ok || len(a.projects) == 0 {
			eff.projects = append(eff.projects, c)
		}
	}
	for _, a := range fromArchive.All() {
		eff.projects = append(eff.projects, a.projects...)
	}
	s.eff = eff
	return eff
}
