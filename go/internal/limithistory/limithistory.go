// Package limithistory: rolling samples of plan-limit percentages per
// provider/window, persisted as history.json's `limitSamples` key ({v:1, keys:{"<provider>|<window>": {p,w,r,s}}}).
//
// Invariants:
//   - Never panics; malformed payloads are ignored and returned unchanged by Attach.
//   - A window instance is identified by resetsAt, give or take the providers' jitter (planning.SameWindow). When
//     resetsAt changes (or appears/disappears) the sample list restarts: old samples belong to the previous window and are never mixed in.
//   - Samples are appended at most once per gapMs and never out of order; capped at capSamples (oldest dropped).
//     At most 64 keys are kept (least recently sampled evicted first).
//   - Attach returns a shallow clone with per-window `samples` copies and never mutates its input; stale samples
//     (resetsAt mismatch) are not attached.
//
// Not safe for concurrent use.
package limithistory

import (
	"math"
	"sort"

	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/planning"
)

const (
	maxKeys    = 64
	keyMax     = 160
	labelMax   = 80
	maxSamples = 288
	minGapMs   = 300_000
)

func idStr(v any) string {
	if s, ok := v.(string); ok {
		s = jsx.Trim(s)
		if s != "" && jsx.Len(s) <= keyMax {
			return s
		}
		return ""
	}
	if n, ok := jsx.Finite(v); ok {
		return jsx.NumString(n)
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

type reset struct {
	v  float64
	ok bool
}

func resetOf(v any) reset {
	n, ok := jsx.Finite(v)
	return reset{n, ok}
}

// same reports whether two reset times belong to one window instance (R101-C3).
func (r reset) same(o reset) bool {
	return r.ok == o.ok && (!r.ok || planning.SameWindow(r.v, o.v))
}

func (r reset) json() any {
	if !r.ok {
		return nil
	}
	return r.v
}

type sample [2]float64

type entry struct {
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
			ts, ok1 := jsx.Finite(pair[0])
			pct, ok2 := jsx.Finite(pair[1])
			if !ok1 || !ok2 || pct < 0 {
				continue
			}
			out = append(out, sample{ts, pct})
		}
	} else if pairs, ok := v.([][2]float64); ok {
		for _, p := range pairs {
			if jsx.IsFinite(p[0]) && jsx.IsFinite(p[1]) && p[1] >= 0 {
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

// Options are createLimitHistory's. State is a previously exported state (ExportState's map or its generic JSON
// decoding).
type Options struct {
	State any
}

// History is createLimitHistory().
type History struct {
	capSamples int
	gapMs      float64
	keys       ordmap.Map[string, *entry] // the least recently sampled first
}

// New is createLimitHistory({state}).
func New(o Options) *History {
	h := &History{capSamples: maxSamples, gapMs: minGapMs}
	h.loadState(o.State)
	return h
}

func (h *History) loadState(raw any) {
	defer func() {
		if recover() != nil {
			h.keys.Clear()
		}
	}()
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
		h.keys.Set(key, &entry{p: label(val["p"]), w: label(val["w"]), r: resetOf(val["r"]), s: s})
		if h.keys.Len() >= maxKeys {
			break
		}
	}
}

// evictIfNeeded drops the least recently sampled key when the map is at the key cap.
func (h *History) evictIfNeeded(keepKey string) {
	if h.keys.Len() < maxKeys || h.keys.Has(keepKey) {
		return
	}
	victim, victimTs := "", math.Inf(1)
	for key, e := range h.keys.All() {
		ts := math.Inf(-1)
		if n := len(e.s); n > 0 {
			ts = e.s[n-1][0]
		}
		if ts < victimTs || (ts == victimTs && key < victim) {
			victim, victimTs = key, ts
		}
	}
	h.keys.Delete(victim)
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
	tOK := jsx.IsFinite(at)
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
			pct, ok := jsx.Finite(win["usedPct"])
			if !ok || pct < 0 {
				continue
			}
			r := resetOf(win["resetsAt"])
			wLabel := label(win["label"])
			key := pid + "|" + wid
			prev, ok := h.keys.Get(key)
			if !ok || !prev.r.same(r) {
				if !tOK {
					continue
				}
				h.evictIfNeeded(key)
				h.keys.Renew(key, &entry{p: pLabel, w: wLabel, r: r, s: []sample{{at, pct}}})
				changed = true
				continue
			}
			if !jsx.SamePtr(prev.p, pLabel) || !jsx.SamePtr(prev.w, wLabel) {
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
			h.keys.Touch(key)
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
				e, ok := h.keys.Get(pid + "|" + wid)
				if !ok || !e.r.same(resetOf(win["resetsAt"])) {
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

// ExportState is exportState(): nil when empty, else {v:1, keys:{key:{p,w,r,s}}}.
func (h *History) ExportState() map[string]any {
	if h.keys.Len() == 0 {
		return nil
	}
	keys := make(map[string]any, h.keys.Len())
	for key, e := range h.keys.All() {
		s := e.s
		if len(s) > h.capSamples {
			s = s[len(s)-h.capSamples:]
		}
		keys[key] = map[string]any{"p": jsx.PtrOrNull(e.p), "w": jsx.PtrOrNull(e.w), "r": e.r.json(), "s": samplesView(s)}
	}
	return map[string]any{"v": 1.0, "keys": keys}
}
