// Package limithistory is the port of src/core/limit-history.js: rolling samples of plan-limit percentages per
// provider/window, persisted as history.json's `limitSamples` key ({v:1, keys:{"<provider>|<window>": {p,w,r,s}}}).
//
// Invariants (same as the JS):
//   - Never panics; malformed payloads are ignored and returned unchanged by Attach.
//   - A window instance is identified by resetsAt, give or take instanceTolMs (the providers' answers jitter; Node
//     compares exactly). When resetsAt changes (or appears/disappears) the sample list
//     restarts: old samples belong to the previous window and are never mixed in.
//   - Samples are appended at most once per minGapMs and never out of order; capped at maxSamples (oldest dropped).
//     At most 64 keys are kept (least recently sampled evicted first).
//   - Attach returns a shallow clone with per-window `samples` copies and never mutates its input; stale samples
//     (resetsAt mismatch) are not attached.
//
// Not safe for concurrent use.
package limithistory

import (
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"kulis/internal/jsx"
)

const (
	maxKeys  = 64
	keyMax   = 160
	labelMax = 80
	// instanceTolMs: reset times closer than this belong to one window (limits compares a reading the same way).
	instanceTolMs = 60_000
)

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

func idStr(v any) string {
	if s, ok := v.(string); ok {
		s = strings.TrimFunc(s, isJSSpace)
		if s != "" && jsx.Len(s) <= keyMax {
			return s
		}
		return ""
	}
	if n, ok := num(v); ok {
		return jsNumber(n)
	}
	return ""
}

// label is a clipped string or nil (JS null).
func label(v any) *string {
	s, ok := v.(string)
	if !ok {
		return nil
	}
	s = jsx.Head(s, labelMax)
	return &s
}

func sameStr(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

type reset struct {
	v  float64
	ok bool
}

func resetOf(v any) reset {
	n, ok := num(v)
	return reset{n, ok}
}

// same reports whether two reset times belong to one window instance (R101-C3).
func (r reset) same(o reset) bool {
	return r.ok == o.ok && (!r.ok || math.Abs(r.v-o.v) < instanceTolMs)
}

func (r reset) json() any {
	if !r.ok {
		return nil
	}
	return r.v
}

type sample [2]float64

type entry struct {
	key  string
	p, w *string
	r    reset
	s    []sample
}

func validSamples(v any, maxSamples int) []sample {
	arr, ok := v.([]any)
	var out []sample
	if ok {
		for _, item := range arr {
			pair, ok := item.([]any)
			if !ok || len(pair) < 2 {
				continue
			}
			ts, ok1 := num(pair[0])
			pct, ok2 := num(pair[1])
			if !ok1 || !ok2 || pct < 0 {
				continue
			}
			out = append(out, sample{ts, pct})
		}
	} else if pairs, ok := v.([][2]float64); ok {
		for _, p := range pairs {
			if finite(p[0]) && finite(p[1]) && p[1] >= 0 {
				out = append(out, sample(p))
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i][0] < out[j][0] })
	// Drop non-increasing timestamps (keep the last value seen for a repeated ts).
	var dedup []sample
	for _, p := range out {
		if n := len(dedup); n > 0 && p[0] <= dedup[n-1][0] {
			dedup[n-1] = p
		} else {
			dedup = append(dedup, p)
		}
	}
	if len(dedup) > maxSamples {
		dedup = dedup[len(dedup)-maxSamples:]
	}
	return dedup
}

// Options are createLimitHistory's. MaxSamples <= 0 = 288. MinGapMs nil (or negative/NaN) = 300000. State is a
// previously exported state (ExportState's map or its generic JSON decoding).
type Options struct {
	MaxSamples int
	MinGapMs   *float64
	State      any
}

// History is createLimitHistory().
type History struct {
	capSamples int
	gapMs      float64
	order      []*entry // insertion order = recency
}

// New is createLimitHistory({maxSamples, minGapMs, state}).
func New(o Options) *History {
	h := &History{capSamples: 288, gapMs: 300_000}
	if o.MaxSamples > 0 {
		h.capSamples = o.MaxSamples
	}
	if o.MinGapMs != nil && finite(*o.MinGapMs) && *o.MinGapMs >= 0 {
		h.gapMs = *o.MinGapMs
	}
	if o.State != nil {
		h.loadState(o.State)
	}
	return h
}

func (h *History) loadState(raw any) {
	defer func() {
		if recover() != nil {
			h.order = nil
		}
	}()
	h.order = nil
	st, ok := raw.(map[string]any)
	if !ok {
		return
	}
	src, ok := st["keys"].(map[string]any)
	if !ok {
		return
	}
	// JS walks the object in insertion order; a decoded Go map has none, so key order stands in.
	names := make([]string, 0, len(src))
	for k := range src {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, key := range names {
		if key == "" || jsx.Len(key) > keyMax {
			continue
		}
		val, ok := src[key].(map[string]any)
		if !ok || val == nil {
			continue
		}
		s := validSamples(val["s"], h.capSamples)
		if len(s) == 0 {
			continue
		}
		h.order = append(h.order, &entry{key: key, p: label(val["p"]), w: label(val["w"]), r: resetOf(val["r"]), s: s})
		if len(h.order) >= maxKeys {
			break
		}
	}
}

func (h *History) find(key string) (*entry, int) {
	for i, e := range h.order {
		if e.key == key {
			return e, i
		}
	}
	return nil, -1
}

func (h *History) remove(i int) { h.order = append(h.order[:i], h.order[i+1:]...) }

// evictIfNeeded drops the least recently sampled key when the map is at the key cap.
func (h *History) evictIfNeeded(keepKey string) {
	if len(h.order) < maxKeys {
		return
	}
	if _, i := h.find(keepKey); i >= 0 {
		return
	}
	victim := -1
	victimTs := math.Inf(1)
	for i, e := range h.order {
		ts := math.Inf(-1)
		if n := len(e.s); n > 0 {
			ts = e.s[n-1][0]
		}
		if ts < victimTs || (ts == victimTs && (victim < 0 || e.key < h.order[victim].key)) {
			victim, victimTs = i, ts
		}
	}
	if victim >= 0 {
		h.remove(victim)
	}
}

// Observe is observe(payload, at): records the limits payload's window percentages at time at (epoch ms; NaN
// only updates labels). Returns whether anything changed.
func (h *History) Observe(payload any, at float64) (changed bool) {
	defer func() {
		if recover() != nil {
			changed = false
		}
	}()
	pl, ok := payload.(map[string]any)
	if !ok {
		return false
	}
	providers, ok := pl["providers"].([]any)
	if !ok {
		return false
	}
	tOK := finite(at)
	for _, pv := range providers {
		prov, ok := pv.(map[string]any)
		if !ok {
			continue
		}
		windows, ok := prov["windows"].([]any)
		if !ok {
			continue
		}
		pid := idStr(prov["id"])
		if pid == "" {
			continue
		}
		pLabel := label(prov["label"])
		for _, wv := range windows {
			win, ok := wv.(map[string]any)
			if !ok {
				continue
			}
			wid := idStr(win["id"])
			if wid == "" {
				continue
			}
			pct, ok := num(win["usedPct"])
			if !ok || pct < 0 {
				continue
			}
			r := resetOf(win["resetsAt"])
			wLabel := label(win["label"])
			key := pid + "|" + wid
			prev, i := h.find(key)
			if prev == nil || !prev.r.same(r) {
				if !tOK {
					continue
				}
				h.evictIfNeeded(key)
				if _, j := h.find(key); j >= 0 {
					h.remove(j)
				}
				h.order = append(h.order, &entry{key: key, p: pLabel, w: wLabel, r: r, s: []sample{{at, pct}}})
				changed = true
				continue
			}
			if !sameStr(prev.p, pLabel) || !sameStr(prev.w, wLabel) {
				prev.p, prev.w = pLabel, wLabel
				changed = true
			}
			if !tOK {
				continue
			}
			if n := len(prev.s); n > 0 {
				last := prev.s[n-1]
				if at-last[0] < h.gapMs || at <= last[0] {
					continue
				}
			}
			prev.s = append(prev.s, sample{at, pct})
			if n := len(prev.s); n > h.capSamples {
				prev.s = append(prev.s[:0:0], prev.s[n-h.capSamples:]...)
			}
			// Refresh insertion order so the key cap evicts least recently observed windows.
			h.remove(i)
			h.order = append(h.order, prev)
			changed = true
		}
	}
	return changed
}

func samplesView(s []sample) []any {
	out := make([]any, len(s))
	for i, p := range s {
		out[i] = []any{p[0], p[1]}
	}
	return out
}

func shallow(m map[string]any) map[string]any {
	out := make(map[string]any, len(m)+1)
	for k, v := range m {
		out[k] = v
	}
	return out
}

// Attach is attach(payload): a shallow clone of the limits payload with each window's current-instance samples
// attached as `samples: [[ts, pct], ...]`. A malformed payload is returned as is.
func (h *History) Attach(payload any) (out any) {
	pl, ok := payload.(map[string]any)
	if !ok {
		return payload
	}
	providers, ok := pl["providers"].([]any)
	if !ok {
		return payload
	}
	defer func() {
		if recover() != nil {
			out = payload
		}
	}()
	nextProviders := make([]any, len(providers))
	for i, pv := range providers {
		prov, ok := pv.(map[string]any)
		if !ok {
			nextProviders[i] = pv
			continue
		}
		np := shallow(prov)
		if windows, ok := prov["windows"].([]any); ok {
			pid := idStr(prov["id"])
			nw := make([]any, len(windows))
			for j, wv := range windows {
				win, ok := wv.(map[string]any)
				if !ok {
					nw[j] = wv
					continue
				}
				next := shallow(win)
				nw[j] = next
				wid := idStr(win["id"])
				if pid == "" || wid == "" {
					continue
				}
				e, _ := h.find(pid + "|" + wid)
				if e == nil || !e.r.same(resetOf(win["resetsAt"])) {
					continue
				}
				if len(e.s) >= 1 {
					next["samples"] = samplesView(e.s)
				}
			}
			np["windows"] = nw
		}
		nextProviders[i] = np
	}
	res := shallow(pl)
	res["providers"] = nextProviders
	return res
}

func strAny(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

// ExportState is exportState(): nil when empty, else {v:1, keys:{key:{p,w,r,s}}}.
func (h *History) ExportState() map[string]any {
	if len(h.order) == 0 {
		return nil
	}
	keys := make(map[string]any, len(h.order))
	for n, e := range h.order {
		if n >= maxKeys {
			break
		}
		s := e.s
		if len(s) > h.capSamples {
			s = s[len(s)-h.capSamples:]
		}
		keys[e.key] = map[string]any{"p": strAny(e.p), "w": strAny(e.w), "r": e.r.json(), "s": samplesView(s)}
	}
	return map[string]any{"v": 1.0, "keys": keys}
}

// jsNumber formats f the way JS String(number) does.
func jsNumber(f float64) string {
	if f == 0 {
		return "0"
	}
	sign := ""
	if f < 0 {
		sign = "-"
		f = -f
	}
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, expS, _ := strings.Cut(e, "e")
	digits := strings.Replace(mant, ".", "", 1)
	x, _ := strconv.Atoi(expS)
	k := len(digits)
	n := x + 1
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	es := "+"
	ex := n - 1
	if ex < 0 {
		es = "-"
		ex = -ex
	}
	m := digits[:1]
	if k > 1 {
		m += "." + digits[1:]
	}
	return sign + m + "e" + es + strconv.Itoa(ex)
}
