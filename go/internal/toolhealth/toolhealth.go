// Package toolhealth is the in-memory tool and MCP server health aggregation (src/core/tool-health.js).
//
// Invariants (same as the JS reference):
//   - Never panics on malformed events; only tool/tool_result/tool_error events are handled and each present
//     event key is deduped (bounded). Unknown types are ignored.
//   - 'tool' counts a call and remembers its start by (sessionId, callId) when callId and a start ts exist.
//     'tool_result' counts success/error and latency (start->result, clamped >= 0, ignored above 24h).
//     'tool_error' counts an error only while no result has landed for that call; a later result is
//     authoritative (it rolls the provisional error back when the result succeeded).
//   - No tool summaries/arguments/paths are stored: only tool names (clipped), MCP server names and numbers.
//   - Maps, pending/completed call tables, dedupe keys and per-tool latency samples are bounded; snapshots
//     return fresh JSON-safe values sorted calls desc then name.
package toolhealth

import (
	"math"
	"sort"
	"strings"
	"unicode"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

const (
	toolNameMax         = 120
	mcpServerMax        = 80
	keyMax              = 240
	latencyCapMs        = 24 * 60 * 60 * 1000
	maxDurationsPerTool = 2048
	maxErrorTsPerTool   = 1024
	callPartMax         = 200
	defaultMaxTools     = 200
	defaultMaxMcp       = 100
	defaultMaxPending   = 4000
	defaultMaxSeen      = 20000
	callKeySeparator    = "\u0000"
	mcpPrefix           = "mcp__"
	mcpSeparator        = "__"
)

func fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func jsTrim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' })
}

// capOpt mirrors the JS cap(): a finite number floored and >= 0, else the default. nil = default.
func capOpt(v *float64, dflt int) int {
	if v == nil || !fin(*v) {
		return dflt
	}
	n := math.Floor(*v)
	if n >= 0 {
		return int(math.Min(n, math.MaxInt32))
	}
	return dflt
}

// Class is the result of ClassifyTool. Mcp "" = not an MCP tool (JS null).
type Class struct {
	Name string
	Mcp  string
}

// ClassifyTool parses a tool name into its clipped display name and optional MCP server:
// `mcp__<server>__<tool>` -> {name, mcp: server}; anything else -> {name, mcp: ""}.
func ClassifyTool(name string) Class {
	raw := jsTrim(name)
	if raw == "" {
		return Class{}
	}
	mcp := ""
	if strings.HasPrefix(raw, mcpPrefix) {
		rest := raw[len(mcpPrefix):]
		i := strings.Index(rest, mcpSeparator)
		// JS: i > 0 && i < rest.length - 2 (UTF-16 units); the separator is ASCII so byte offsets agree on the left.
		if i > 0 && jsx.Len(rest[:i]) < jsx.Len(rest)-2 {
			if server := jsTrim(rest[:i]); server != "" {
				mcp = jsx.Head(server, mcpServerMax)
			}
		}
	}
	return Class{Name: jsx.Head(raw, toolNameMax), Mcp: mcp}
}

func quantile(sorted []float64, p float64) any {
	if len(sorted) == 0 {
		return nil
	}
	idx := int(math.Min(float64(len(sorted)-1), math.Max(0, math.Ceil(float64(p*float64(len(sorted))))-1)))
	return sorted[idx]
}

// lru is an insertion-ordered bounded map (JS Map with delete-then-set refresh and oldest-first eviction).
type lru[V any] struct {
	m     map[string]*lruEnt[V]
	head  *lruEnt[V]
	tail  *lruEnt[V]
	limit int
}

type lruEnt[V any] struct {
	key        string
	val        V
	prev, next *lruEnt[V]
}

func newLRU[V any](limit int) *lru[V] { return &lru[V]{m: map[string]*lruEnt[V]{}, limit: limit} }

func (l *lru[V]) get(k string) (V, bool) {
	if e := l.m[k]; e != nil {
		return e.val, true
	}
	var z V
	return z, false
}

func (l *lru[V]) has(k string) bool { return l.m[k] != nil }

func (l *lru[V]) unlink(e *lruEnt[V]) {
	if e.prev != nil {
		e.prev.next = e.next
	} else {
		l.head = e.next
	}
	if e.next != nil {
		e.next.prev = e.prev
	} else {
		l.tail = e.prev
	}
	e.prev, e.next = nil, nil
}

func (l *lru[V]) del(k string) {
	if e := l.m[k]; e != nil {
		l.unlink(e)
		delete(l.m, k)
	}
}

// set is setBounded: re-inserts the key at the newest end and evicts the oldest beyond limit.
func (l *lru[V]) set(k string, v V) {
	if l.limit <= 0 {
		return
	}
	l.del(k)
	e := &lruEnt[V]{key: k, val: v, prev: l.tail}
	if l.tail != nil {
		l.tail.next = e
	} else {
		l.head = e
	}
	l.tail = e
	l.m[k] = e
	for len(l.m) > l.limit {
		l.del(l.head.key)
	}
}

// sample is one measured call: its end and how long it took.
type sample struct{ ts, ms float64 }

type toolRow struct {
	name, mcp   string
	calls       int
	errors      int
	errorTs     []float64
	durations   []sample
	lastTs      float64             // NaN = null
	lastErrorAt float64             // NaN = null
	sids        map[string]struct{} // sessions that called it (only with TrackSessions)
}

type pendingCall struct {
	name         string
	startTs      float64
	errorCounted bool
	errorTs      float64 // NaN = null
}

type doneCall struct {
	errorCounted bool
	errorTs      float64
}

// Options configures New. Nil caps use the JS defaults (200 tools, 100 MCP servers, 4000 pending, 20000 keys).
type Options struct {
	Now        func() float64
	MaxTools   *float64
	MaxMcp     *float64
	MaxPending *float64
	MaxSeen    *float64
	// TrackSessions remembers which sessions called a tool, which ForgetSession needs.
	TrackSessions bool
}

// Health aggregates tool health. Not safe for concurrent use.
type Health struct {
	now                                   func() float64
	capTools, capMcp, capPending, capSeen int
	track                                 bool
	tools                                 map[string]*toolRow
	toolOrder                             []string
	pending                               *lru[*pendingCall]
	completed                             *lru[doneCall]
	seen                                  *lru[struct{}]
}

// New is createToolHealth.
func New(o Options) *Health {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	h := &Health{now: now, capTools: capOpt(o.MaxTools, defaultMaxTools), capMcp: capOpt(o.MaxMcp, defaultMaxMcp),
		capPending: capOpt(o.MaxPending, defaultMaxPending), capSeen: capOpt(o.MaxSeen, defaultMaxSeen), tools: map[string]*toolRow{}, track: o.TrackSessions}
	h.pending = newLRU[*pendingCall](h.capPending)
	h.completed = newLRU[doneCall](h.capPending)
	h.seen = newLRU[struct{}](h.capSeen)
	return h
}

func (h *Health) remember(key string) bool {
	if key == "" || h.capSeen <= 0 {
		return true
	}
	if h.seen.has(key) {
		return false
	}
	h.seen.set(key, struct{}{})
	return true
}

func (h *Health) ensureTool(name, mcp string) *toolRow {
	if row := h.tools[name]; row != nil {
		row.mcp = mcp
		return row
	}
	if h.capTools <= 0 {
		return nil
	}
	row := &toolRow{name: name, mcp: mcp, lastTs: math.NaN(), lastErrorAt: math.NaN()}
	h.tools[name] = row
	h.toolOrder = append(h.toolOrder, name)
	if n := len(h.toolOrder) - 1; n >= h.capTools {
		// Drop the tool that was used last the longest ago (never the new one): the first scan reads the newest files
		// first, so the first observed tools are the ones in use.
		drop := 0
		for i := 1; i < n; i++ {
			if olderTs(h.tools[h.toolOrder[i]].lastTs, h.tools[h.toolOrder[drop]].lastTs) {
				drop = i
			}
		}
		delete(h.tools, h.toolOrder[drop])
		h.toolOrder = append(h.toolOrder[:drop], h.toolOrder[drop+1:]...)
	}
	return row
}

// olderTs reports a < b, with NaN (no time) before every time.
func olderTs(a, b float64) bool { return a < b || math.IsNaN(a) && !math.IsNaN(b) }

func callKeyOf(ev *event.Event) string {
	if ev.CallID == "" {
		return ""
	}
	return jsx.Head(ev.SessionID, callPartMax) + callKeySeparator + jsx.Head(ev.CallID, callPartMax)
}

func maxNullable(cur, ts float64) float64 {
	if math.IsNaN(cur) {
		return ts
	}
	return math.Max(cur, ts)
}

func touchTs(row *toolRow, ts float64) {
	if !fin(ts) {
		return
	}
	row.lastTs = maxNullable(row.lastTs, ts)
}

func addError(row *toolRow, ts float64) {
	row.errors++
	if fin(ts) {
		row.errorTs = append(row.errorTs, ts)
		if len(row.errorTs) > maxErrorTsPerTool {
			oldest := 0
			for i, x := range row.errorTs {
				if x < row.errorTs[oldest] {
					oldest = i
				}
			}
			row.errorTs = append(row.errorTs[:oldest], row.errorTs[oldest+1:]...)
		}
		row.lastErrorAt = maxNullable(row.lastErrorAt, ts)
	}
}

func removeError(row *toolRow, ts float64) {
	if row.errors > 0 {
		row.errors--
	}
	if !fin(ts) {
		return
	}
	for i := len(row.errorTs) - 1; i >= 0; i-- {
		if row.errorTs[i] == ts {
			row.errorTs = append(row.errorTs[:i], row.errorTs[i+1:]...)
			break
		}
	}
	latest := math.NaN()
	for _, x := range row.errorTs {
		if math.IsNaN(latest) || x > latest {
			latest = x
		}
	}
	row.lastErrorAt = latest
}

func rawToolName(ev *event.Event) string {
	if ev.Tool != nil {
		return ev.Tool.Name
	}
	return ""
}

// ForgetSession drops the tools that no other session has called (late hidden-project discovery): their names, often an
// MCP server's, come from that session alone. The numbers of shared tools stay.
func (h *Health) ForgetSession(sid string) {
	kept := h.toolOrder[:0]
	for _, name := range h.toolOrder {
		row := h.tools[name]
		if _, used := row.sids[sid]; used {
			delete(row.sids, sid)
			if len(row.sids) == 0 {
				delete(h.tools, name)
				continue
			}
		}
		kept = append(kept, name)
	}
	clear(h.toolOrder[len(kept):])
	h.toolOrder = kept
}

func (h *Health) onTool(ev *event.Event) {
	raw := rawToolName(ev)
	if raw == "" {
		return
	}
	cl := ClassifyTool(raw)
	if cl.Name == "" {
		return
	}
	row := h.ensureTool(cl.Name, cl.Mcp)
	if row == nil {
		return
	}
	row.calls++
	if h.track {
		if row.sids == nil {
			row.sids = map[string]struct{}{}
		}
		row.sids[ev.SessionID] = struct{}{}
	}
	ts := ev.Ts
	touchTs(row, ts)
	if h.capPending <= 0 {
		return
	}
	if ck := callKeyOf(ev); ck != "" && fin(ts) {
		h.pending.set(ck, &pendingCall{name: cl.Name, startTs: ts, errorTs: math.NaN()})
	}
}

func (h *Health) onToolResult(ev *event.Event) {
	ts := ev.Ts
	ck := callKeyOf(ev)
	if ck != "" && h.completed.has(ck) {
		return // same call id already has a result
	}
	var state *pendingCall
	if ck != "" {
		if p, ok := h.pending.get(ck); ok {
			state = p
			h.pending.del(ck)
		}
	}
	var row *toolRow
	name := ""
	startTs := math.NaN()
	errorCounted := false
	errorTs := math.NaN()
	if state != nil {
		row = h.tools[state.name]
		name = state.name
		startTs = state.startTs
		errorCounted = state.errorCounted
		errorTs = state.errorTs
	} else {
		// A result without an observed start can only be attributed if the event still names the tool.
		// It never invents a call; only the outcome/latency of an existing tool may be updated.
		raw := rawToolName(ev)
		if raw == "" {
			if ck != "" {
				h.completed.set(ck, doneCall{errorTs: math.NaN()})
			}
			return
		}
		if cl := ClassifyTool(raw); cl.Name != "" {
			row = h.tools[cl.Name]
		}
		if row != nil {
			name = row.name
		}
	}
	if row == nil {
		if ck != "" {
			h.completed.set(ck, doneCall{errorTs: math.NaN()})
		}
		return
	}
	ok := ev.OK == nil || *ev.OK
	if !ok {
		if !errorCounted {
			addError(row, ts)
			errorCounted = true
			errorTs = ts
		}
	} else if errorCounted {
		removeError(row, errorTs)
		errorCounted = false
		errorTs = math.NaN()
	}
	if fin(startTs) && fin(ts) {
		if d := ts - startTs; d <= latencyCapMs {
			row.durations = append(row.durations, sample{ts, math.Max(0, d)})
			if len(row.durations) > maxDurationsPerTool {
				oldest := 0
				for i := range row.durations {
					if row.durations[i].ts < row.durations[oldest].ts {
						oldest = i
					}
				}
				row.durations = append(row.durations[:oldest], row.durations[oldest+1:]...)
			}
		}
	}
	touchTs(row, ts)
	if ck != "" && name != "" {
		h.completed.set(ck, doneCall{errorCounted, errorTs})
	}
}

func (h *Health) onToolError(ev *event.Event) {
	ck := callKeyOf(ev)
	if ck == "" || h.completed.has(ck) {
		return // tool_result is authoritative once it lands
	}
	state, ok := h.pending.get(ck)
	if !ok || state.errorCounted {
		return
	}
	row := h.tools[state.name]
	if row == nil {
		return
	}
	ts := ev.Ts
	addError(row, ts)
	state.errorCounted = true
	state.errorTs = ts
	touchTs(row, ts)
}

// Observe feeds one event; only tool, tool_result and tool_error events matter. Never panics.
func (h *Health) Observe(ev *event.Event) {
	defer func() { _ = recover() }()
	if ev == nil {
		return
	}
	switch ev.Type {
	case "tool", "tool_result", "tool_error":
	default:
		return
	}
	if ev.Key != "" && !h.remember(jsx.Head(ev.Key, keyMax)) {
		return
	}
	switch ev.Type {
	case "tool":
		h.onTool(ev)
	case "tool_result":
		h.onToolResult(ev)
	default:
		h.onToolError(ev)
	}
}

func nullable(v float64) any {
	if fin(v) {
		return v
	}
	return nil
}

func rate(errors, calls int) any {
	if calls > 0 {
		return float64(errors) / float64(calls)
	}
	return nil
}

func sortedCopy(xs []sample) []float64 {
	out := make([]float64, len(xs))
	for i, x := range xs {
		out[i] = x.ms
	}
	sort.Float64s(out)
	return out
}

func (h *Health) generatedAt(at float64) float64 {
	if fin(at) {
		return at
	}
	if n := h.safeNow(); fin(n) {
		return n
	}
	return 0
}

func (h *Health) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = math.NaN()
		}
	}()
	return h.now()
}

// Snapshot is the API view: {generatedAt, tools: [...], mcp: [...], totals: {calls, errors, latencySamples}}.
// A non-finite at falls back to now(). (app.js: toolHealth.snapshot(Date.now()))
func (h *Health) Snapshot(at float64) (res map[string]any) {
	ga := h.generatedAt(at)
	defer func() {
		if recover() != nil {
			res = map[string]any{"generatedAt": ga, "tools": []any{}, "mcp": []any{},
				"totals": map[string]any{"calls": 0, "errors": 0, "latencySamples": 0}}
		}
	}()
	type mcpAgg struct {
		server              string
		calls, errors, n    int
		durations           []sample
		lastTs, lastErrorAt float64
	}
	type trow struct {
		name  string
		calls int
		view  map[string]any
	}
	rows := []trow{}
	mcpMap := map[string]*mcpAgg{}
	mcpOrder := []string{}
	totalCalls, totalErrors, totalSamples := 0, 0, 0
	for _, name := range h.toolOrder {
		s := h.tools[name]
		sorted := sortedCopy(s.durations)
		var mcp any
		if s.mcp != "" {
			mcp = s.mcp
		}
		rows = append(rows, trow{s.name, s.calls, map[string]any{
			"name": s.name, "mcp": mcp, "calls": s.calls, "errors": s.errors, "errorRate": rate(s.errors, s.calls),
			"p50Ms": quantile(sorted, 0.5), "p95Ms": quantile(sorted, 0.95), "latencySamples": len(sorted),
			"lastTs": nullable(s.lastTs), "lastErrorAt": nullable(s.lastErrorAt),
		}})
		totalCalls += s.calls
		totalErrors += s.errors
		totalSamples += len(sorted)
		if s.mcp == "" {
			continue
		}
		m := mcpMap[s.mcp]
		if m == nil {
			m = &mcpAgg{server: s.mcp, lastTs: math.NaN(), lastErrorAt: math.NaN()}
			mcpMap[s.mcp] = m
			mcpOrder = append(mcpOrder, s.mcp)
		}
		m.calls += s.calls
		m.errors += s.errors
		m.n++
		m.durations = append(m.durations, s.durations...)
		if fin(s.lastTs) {
			m.lastTs = maxNullable(m.lastTs, s.lastTs)
		}
		if fin(s.lastErrorAt) {
			m.lastErrorAt = maxNullable(m.lastErrorAt, s.lastErrorAt)
		}
	}
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].calls != rows[j].calls {
			return rows[i].calls > rows[j].calls
		}
		return rows[i].name < rows[j].name
	})
	toolRows := []any{}
	for i, r := range rows {
		if i >= h.capTools {
			break
		}
		toolRows = append(toolRows, r.view)
	}
	type mrow struct {
		server string
		calls  int
		view   map[string]any
	}
	mrows := []mrow{}
	for _, k := range mcpOrder {
		m := mcpMap[k]
		sorted := sortedCopy(m.durations)
		mrows = append(mrows, mrow{m.server, m.calls, map[string]any{
			"server": m.server, "calls": m.calls, "errors": m.errors, "errorRate": rate(m.errors, m.calls),
			"p50Ms": quantile(sorted, 0.5), "p95Ms": quantile(sorted, 0.95), "latencySamples": len(sorted),
			"tools": m.n, "lastTs": nullable(m.lastTs), "lastErrorAt": nullable(m.lastErrorAt),
		}})
	}
	sort.SliceStable(mrows, func(i, j int) bool {
		if mrows[i].calls != mrows[j].calls {
			return mrows[i].calls > mrows[j].calls
		}
		return mrows[i].server < mrows[j].server
	})
	mcpRows := []any{}
	for i, r := range mrows {
		if i >= h.capMcp {
			break
		}
		mcpRows = append(mcpRows, r.view)
	}
	return map[string]any{
		"generatedAt": ga,
		"tools":       toolRows,
		"mcp":         mcpRows,
		"totals":      map[string]any{"calls": totalCalls, "errors": totalErrors, "latencySamples": totalSamples},
	}
}
