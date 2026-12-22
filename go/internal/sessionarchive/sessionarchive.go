// Package sessionarchive is the port of src/core/session-archive.js: a compact, privacy-safe archive of sessions
// for the dashboard's session list, persisted as history.json's `sessions` key.
//
// Invariants (same as the JS):
//   - Pure: no filesystem, no network, never panics on malformed input.
//   - The raw session id is never stored. The dedupe key `h` is the first 12 hex chars of sha1(id).
//   - Bounds: records older than keepDays are pruned on upsert; at most maxPerDay records per local day (newest ts
//     first); at most maxSessions records overall (newest ts first).
//   - ExportState returns plain JSON records; LoadState sanitizes shapes and caps and replaces the state.
//
// Not safe for concurrent use.
package sessionarchive

import (
	"crypto/sha1"
	"encoding/hex"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"kulis/internal/jsx"
)

const day = 86_400_000.0

var hashRe = regexp.MustCompile(`^[a-f0-9]{12}$`)

var bases = map[string]bool{"billed": true, "notional": true, "unpriced": true, "none": true}

func finite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

func num(v any) (float64, bool) {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int:
		f = float64(x)
	case int64:
		f = float64(x)
	case int32:
		f = float64(x)
	case uint64:
		f = float64(x)
	default:
		return 0, false
	}
	return f, finite(f)
}

func isJSSpace(r rune) bool { return r != 0x85 && (r == 0xFEFF || unicode.IsSpace(r)) }

// clip: trimmed and cut to max UTF-16 units; "" stands for JS null.
func clip(s string, max int) string {
	s = strings.TrimFunc(s, isJSSpace)
	if s == "" {
		return ""
	}
	return jsx.Head(s, max)
}

func clipAny(v any, max int) string {
	s, _ := v.(string)
	return clip(s, max)
}

func nonNeg(v any) *float64 {
	if n, ok := num(v); ok && n >= 0 {
		return &n
	}
	return nil
}

func nonNegF(p *float64) *float64 {
	if p != nil && finite(*p) && *p >= 0 {
		n := *p
		return &n
	}
	return nil
}

// TokenTotal is tokenTotal(tokens): a non-negative number as is, or the sum of the input/output/in/out/cacheRead/
// cacheWrite fields of an object (map[string]any); anything else is 0.
func TokenTotal(tokens any) float64 {
	if n, ok := num(tokens); ok && n >= 0 {
		return n
	}
	m, ok := tokens.(map[string]any)
	if !ok {
		return 0
	}
	sum := 0.0
	for _, k := range []string{"input", "output", "cacheRead", "cacheWrite", "in", "out"} {
		if x, ok := num(m[k]); ok && x >= 0 {
			sum += x
		}
	}
	return sum
}

type record struct {
	h                                   string
	ts, end, tokens                     float64
	harness, model, project, projectKey string // "" = null / absent
	api, billed                         *float64
	basis                               string // "" = null
	partial                             bool
	dayKey                              int64 // local calendar day of ts (cap bookkeeping only)
}

func strOrNil(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func ptrOrNil(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}

func (r *record) view(withKey bool) map[string]any {
	m := map[string]any{
		"h": r.h, "ts": r.ts, "end": r.end, "harness": strOrNil(r.harness), "model": strOrNil(r.model),
		"project": strOrNil(r.project), "tokens": r.tokens, "api": ptrOrNil(r.api), "billed": ptrOrNil(r.billed),
		"basis": strOrNil(r.basis), "partial": r.partial,
	}
	if withKey && r.projectKey != "" {
		m["projectKey"] = r.projectKey
	}
	return m
}

// localDay is the local calendar day of ts as a sortable integer (yyyymmdd); used only for the per-day cap.
func localDay(ts float64) int64 {
	if math.Abs(ts) > 8.64e15 {
		return 0
	}
	d := time.UnixMilli(int64(math.Trunc(ts))).In(time.Local)
	return int64(d.Year())*10000 + int64(d.Month())*100 + int64(d.Day())
}

func hashID(id string) string {
	sum := sha1.Sum([]byte(id))
	return hex.EncodeToString(sum[:])[:12]
}

func basisOf(s string) string {
	if bases[s] {
		return s
	}
	return ""
}

// compactRecord builds a record from a stored (JSON-decoded) record; nil when invalid.
func compactRecord(v any) *record {
	m, ok := v.(map[string]any)
	if !ok || m == nil {
		return nil
	}
	h, _ := m["h"].(string)
	ts, tsOK := num(m["ts"])
	if !hashRe.MatchString(h) || !tsOK {
		return nil
	}
	r := &record{h: h, ts: ts, end: ts}
	if e, ok := num(m["end"]); ok {
		r.end = e
	}
	r.model = clipAny(m["model"], 120)
	r.project = clipAny(m["project"], 120)
	r.projectKey = clipAny(m["projectKey"], 200)
	r.harness = clipAny(m["harness"], 40)
	if t := nonNeg(m["tokens"]); t != nil {
		r.tokens = *t
	}
	r.api = nonNeg(m["api"])
	r.billed = nonNeg(m["billed"])
	b, _ := m["basis"].(string)
	r.basis = basisOf(b)
	r.partial = m["partial"] == true
	r.dayKey = localDay(ts)
	return r
}

// Options are createSessionArchive's. Zero values take the JS defaults (4000 sessions, 80 per day, 400 days).
// KeepDays uses a pointer because 0 is a valid value (keep nothing older than now).
type Options struct {
	Now         func() float64
	MaxSessions int
	MaxPerDay   int
	KeepDays    *int
}

// Archive is createSessionArchive().
type Archive struct {
	now                 func() float64
	capSessions, capDay int
	capDays             int
	m                   map[string]*record
	loadedNewest        float64                      // ts of the newest record LoadState took, NaN when none
	days                map[int64]map[string]*record // m by dayKey
	oldest              float64                      // no record is older than this
}

func (a *Archive) clear() {
	a.m, a.days, a.oldest = map[string]*record{}, map[int64]map[string]*record{}, math.Inf(1)
}

func (a *Archive) put(r *record) {
	a.del(r.h)
	a.m[r.h] = r
	d := a.days[r.dayKey]
	if d == nil {
		d = map[string]*record{}
		a.days[r.dayKey] = d
	}
	d[r.h] = r
	a.oldest = math.Min(a.oldest, r.ts)
}

func (a *Archive) del(h string) {
	r := a.m[h]
	if r == nil {
		return
	}
	delete(a.m, h)
	d := a.days[r.dayKey]
	delete(d, h)
	if len(d) == 0 {
		delete(a.days, r.dayKey)
	}
}

func clampInt(v, dflt, lo, hi int) int {
	if v == 0 {
		return dflt
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// New is createSessionArchive({now, maxSessions, maxPerDay, keepDays}).
func New(o Options) *Archive {
	a := &Archive{now: o.Now, capSessions: clampInt(o.MaxSessions, 4000, 1, 100000), capDay: clampInt(o.MaxPerDay, 80, 1, 10000), capDays: 400, loadedNewest: math.NaN()}
	a.clear()
	if o.KeepDays != nil {
		a.capDays = min(10000, max(0, *o.KeepDays))
	}
	return a
}

func (a *Archive) clock() (t float64) {
	defer func() {
		if recover() != nil {
			t = jsx.NowMs()
		}
	}()
	if a.now != nil {
		if t = a.now(); finite(t) {
			return t
		}
	}
	return jsx.NowMs()
}

// newestFirst orders records by ts desc, then hash asc (deterministic).
func newestFirst(list []*record) {
	sort.Slice(list, func(i, j int) bool {
		if list[i].ts != list[j].ts {
			return list[i].ts > list[j].ts
		}
		return list[i].h < list[j].h
	})
}

// prune applies the day and session caps to loaded state.
func (a *Archive) prune() {
	if len(a.m) <= a.capDay && len(a.m) <= a.capSessions {
		return
	}
	all := make([]*record, 0, len(a.m))
	for _, r := range a.m {
		all = append(all, r)
	}
	newestFirst(all)
	if len(all) > a.capDay {
		perDay := map[int64]int{}
		kept := all[:0]
		for _, r := range all {
			n := perDay[r.dayKey] + 1
			if n > a.capDay {
				a.del(r.h)
				continue
			}
			perDay[r.dayKey] = n
			kept = append(kept, r)
		}
		all = kept
	}
	for _, r := range all[min(len(all), a.capSessions):] {
		a.del(r.h)
	}
}

// older reports whether x goes before y when a cap is exceeded (the reverse of newestFirst).
func older(x, y *record) bool { return x.ts < y.ts || x.ts == y.ts && x.h > y.h }

// pruneAge drops the records older than the archive keeps.
func (a *Archive) pruneAge(now float64) {
	cutoff := now - float64(float64(a.capDays)*day)
	if a.oldest >= cutoff {
		return
	}
	a.oldest = math.Inf(1)
	for h, x := range a.m {
		if x.ts < cutoff {
			a.del(h)
		} else {
			a.oldest = math.Min(a.oldest, x.ts)
		}
	}
}

// capAfter applies the caps after r was put. They held before, so only r's day and the total can be over, by one record:
// the oldest one goes. No sort over all records: with more sessions than the caps keep, every update of a session that is
// not kept comes here.
func (a *Archive) capAfter(r *record) {
	from := a.days[r.dayKey]
	if len(from) <= a.capDay {
		if len(a.m) <= a.capSessions {
			return
		}
		from = a.m
	}
	var last *record
	for _, x := range from {
		if last == nil || older(x, last) {
			last = x
		}
	}
	a.del(last.h)
}

// Input is the session summary app.js hands to upsert(). StartedAt/LastActivityAt are epoch ms (NaN = missing;
// a missing StartedAt rejects the record). Tokens is the token total (see TokenTotal); negative/NaN counts as 0.
// Basis is billed|notional|unpriced|none (anything else = null). Empty strings are JS null.
type Input struct {
	ID, Harness, Model, Project, ProjectKey, Basis string
	StartedAt, LastActivityAt                      float64
	Tokens                                         float64
	ApiEquivalentUsd, BilledUsd                    *float64
	Partial                                        bool
}

// Upsert is upsert(rec): it stores the compact record under sha1(id) and reports whether it survived pruning.
func (a *Archive) Upsert(in Input) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	id := strings.TrimFunc(in.ID, isJSSpace)
	if id == "" || !finite(in.StartedAt) {
		return false
	}
	r := &record{
		h: hashID(id), ts: in.StartedAt, end: in.StartedAt,
		harness: clip(in.Harness, 40), model: clip(in.Model, 120), project: clip(in.Project, 120), projectKey: clip(in.ProjectKey, 200),
		basis: basisOf(in.Basis), billed: nonNegF(in.BilledUsd), partial: in.Partial,
	}
	if finite(in.LastActivityAt) {
		r.end = in.LastActivityAt
	}
	if finite(in.Tokens) && in.Tokens >= 0 {
		r.tokens = in.Tokens
	}
	if r.basis != "unpriced" && r.basis != "none" {
		r.api = nonNegF(in.ApiEquivalentUsd)
	}
	r.dayKey = localDay(r.ts)
	a.put(r)
	// The age is counted from the newest loaded record when that is before now: a clock that is far ahead must not
	// make every saved session "too old" and lose them with the next save.
	now := a.clock()
	if a.loadedNewest < now {
		now = a.loadedNewest
	}
	a.pruneAge(now)
	if a.m[r.h] != nil {
		a.capAfter(r)
	}
	_, ok = a.m[r.h]
	return ok
}

// ListOptions: Days (clamped 1..400; NaN = 30), At (NaN = now), Limit (clamped 1..500; NaN = 200). As in the JS a
// zero Days or Limit clamps to 1, so set every field (app.js passes {days: n, at: clock(), limit: 200}).
type ListOptions struct {
	Days  float64
	At    float64
	Limit float64
}

func clampF(v, dflt, lo, hi float64) int {
	if !finite(v) {
		return int(dflt)
	}
	return int(math.Min(hi, math.Max(lo, math.Floor(v))))
}

// List is list({days, at, limit}): records with ts within the last `days` days of `at`, newest first, without
// projectKey (it is kept in the persisted state only, for hidden-project scrubbing).
func (a *Archive) List(o ListOptions) (out []any) {
	defer func() {
		if recover() != nil {
			out = []any{}
		}
	}()
	d := clampF(o.Days, 30, 1, 400)
	t := o.At
	if !finite(t) {
		t = a.clock()
	}
	lim := clampF(o.Limit, 200, 1, 500)
	cutoff := t - float64(float64(d)*day)
	var list []*record
	for _, r := range a.m {
		if r.ts >= cutoff {
			list = append(list, r)
		}
	}
	newestFirst(list)
	if len(list) > lim {
		list = list[:lim]
	}
	out = make([]any, len(list))
	for i, r := range list {
		out[i] = r.view(false)
	}
	return out
}

// ExportState is exportState(): the records (newest first, capped) as plain JSON objects, projectKey included.
func (a *Archive) ExportState() []any {
	list := make([]*record, 0, len(a.m))
	for _, r := range a.m {
		list = append(list, r)
	}
	newestFirst(list)
	if len(list) > a.capSessions {
		list = list[:a.capSessions]
	}
	out := make([]any, len(list))
	for i, r := range list {
		out[i] = r.view(true)
	}
	return out
}

// LoadState is loadState(state): state is the JSON-decoded `sessions` array ([]any) or ExportState's result.
// Malformed entries are skipped; duplicate hashes keep the newest timestamp; caps are applied.
func (a *Archive) LoadState(state any) {
	defer func() {
		if recover() != nil {
			a.clear()
		}
	}()
	a.loadedNewest = math.NaN()
	next := map[string]*record{}
	rows, _ := state.([]any)
	for _, item := range rows {
		r := compactRecord(item)
		if r == nil {
			continue
		}
		if prev, ok := next[r.h]; !ok || r.ts >= prev.ts {
			next[r.h] = r
		}
		if !(a.loadedNewest >= r.ts) {
			a.loadedNewest = r.ts
		}
	}
	a.clear()
	for _, r := range next {
		a.put(r)
	}
	a.prune()
}

// Count is count(): the number of archived records.
func (a *Archive) Count() int { return len(a.m) }

// Forget is forget(id): drops the archived record for a raw session id (late hidden-project discovery).
func (a *Archive) Forget(id string) bool {
	id = strings.TrimFunc(id, isJSSpace)
	if id == "" {
		return false
	}
	h := hashID(id)
	if _, ok := a.m[h]; !ok {
		return false
	}
	a.del(h)
	return true
}
