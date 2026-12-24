// Package pricewatch: it watches model price snapshots (input/output USD
// per million tokens) and reports changes. Persisted as history.json's `prices` key
// ({models:{"<provider>|<model>": {m,p,i,o,c,ts}}}).
//
// Invariants:
//   - Never panics; invalid rows are ignored. Only model names, providers and numbers are kept.
//   - A row is valid when model is non-empty and inputPerM/outputPerM are finite numbers >= 0.
//   - Change detection compares the stored previous snapshot (i/o) with a 1e-12 epsilon; the first observation of
//     a key never alerts. Snapshot timestamps update on every valid observation.
//   - At most maxModels snapshots are kept (most recently observed: newest ts, then latest insertion).
//
// Not safe for concurrent use.
package pricewatch

import (
	"math"
	"sort"

	"kulis/internal/jsx"
	"kulis/internal/ordmap"
)

const (
	maxModels   = 200
	modelMax    = 120
	providerMax = 80
	eps         = 1e-12
)

// Row is one used model price (app.js usedPriceRows()). Provider "" = null. CacheReadPerM nil = unknown.
type Row struct {
	Model, Provider       string
	InputPerM, OutputPerM float64
	CacheReadPerM         *float64
}

// Rate is a {inputPerM, outputPerM} pair.
type Rate struct {
	InputPerM  float64 `json:"inputPerM"`
	OutputPerM float64 `json:"outputPerM"`
}

// Change is one detected price change. Provider nil = JS null.
type Change struct {
	Key      string  `json:"key"`
	Model    string  `json:"model"`
	Provider *string `json:"provider"`
	From     Rate    `json:"from"`
	To       Rate    `json:"to"`
}

type snap struct {
	m, p string // p "" = null
	i, o float64
	c    *float64
	ts   float64
}

// Options are createPriceWatch's. State is a previously exported state (ExportState's map or its generic JSON decoding).
type Options struct {
	State any
}

// Watch is createPriceWatch().
type Watch struct {
	capModels int
	models    ordmap.Map[string, *snap] // the least recently observed first
}

// New is createPriceWatch({state}).
func New(o Options) *Watch {
	w := &Watch{capModels: maxModels}
	w.bind(o.State)
	return w
}

func nonNeg(v any) (float64, bool) {
	n, ok := jsx.Finite(v)
	return n, ok && n >= 0
}

func (w *Watch) bind(raw any) {
	defer func() {
		if recover() != nil {
			w.models.Clear()
		}
	}()
	st, ok := raw.(map[string]any)
	if !ok {
		return
	}
	models, ok := st["models"].(map[string]any)
	if !ok {
		return
	}
	// JS walks the object in insertion order; a decoded Go map has none, so key order stands in.
	keys := make([]string, 0, len(models))
	for k := range models {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if key == "" {
			continue
		}
		val, ok := models[key].(map[string]any)
		if !ok || val == nil {
			continue
		}
		ms, _ := val["m"].(string)
		m := jsx.TrimHead(ms, modelMax)
		if m == "" {
			continue
		}
		i, ok1 := nonNeg(val["i"])
		o, ok2 := nonNeg(val["o"])
		if !ok1 || !ok2 {
			continue
		}
		ps, _ := val["p"].(string)
		s := &snap{m: m, p: jsx.TrimHead(ps, providerMax), i: i, o: o}
		if c, ok := nonNeg(val["c"]); ok {
			s.c = &c
		}
		if ts, ok := jsx.Finite(val["ts"]); ok {
			s.ts = ts
		}
		w.models.Renew(key, s)
	}
	w.prune()
}

// prune drops the oldest snapshots (oldest ts first; ties drop earlier-inserted keys first) above the cap.
func (w *Watch) prune() {
	drop := w.models.Len() - w.capModels
	if drop <= 0 {
		return
	}
	keys := make([]string, 0, w.models.Len())
	ts := make(map[string]float64, w.models.Len())
	for k, s := range w.models.All() {
		keys = append(keys, k)
		ts[k] = s.ts
	}
	sort.SliceStable(keys, func(a, b int) bool { return ts[keys[a]] < ts[keys[b]] })
	for _, k := range keys[:drop] {
		w.models.Delete(k)
	}
}

// Observe is observe(rows, at): records the rows' prices at time at (epoch ms; NaN = now) and returns the changes.
func (w *Watch) Observe(rows []Row, at float64) (changes []Change) {
	defer func() {
		if recover() != nil {
			changes = nil
		}
	}()
	t := at
	if !jsx.IsFinite(t) {
		t = jsx.NowMs()
	}
	for _, row := range rows {
		model := jsx.TrimHead(row.Model, modelMax)
		if model == "" {
			continue
		}
		i, o := row.InputPerM, row.OutputPerM
		if !jsx.IsFinite(i) || i < 0 || !jsx.IsFinite(o) || o < 0 {
			continue
		}
		provider := jsx.TrimHead(row.Provider, providerMax)
		var c *float64
		if row.CacheReadPerM != nil && jsx.IsFinite(*row.CacheReadPerM) && *row.CacheReadPerM >= 0 {
			v := *row.CacheReadPerM
			c = &v
		}
		key := provider + "|" + model
		if prev, ok := w.models.Get(key); ok && (math.Abs(prev.i-i) > eps || math.Abs(prev.o-o) > eps) {
			var pp *string
			if provider != "" {
				p := provider
				pp = &p
			}
			changes = append(changes, Change{Key: key, Model: model, Provider: pp,
				From: Rate{prev.i, prev.o}, To: Rate{i, o}})
		}
		// Refresh insertion order so the model cap evicts least recently observed rows.
		w.models.Renew(key, &snap{m: model, p: provider, i: i, o: o, c: c, ts: t})
		w.prune()
	}
	return changes
}

// ExportState is exportState(): nil when empty, else {models:{key:{m,p,i,o,c,ts}}}.
func (w *Watch) ExportState() map[string]any {
	if w.models.Len() == 0 {
		return nil
	}
	models := make(map[string]any, w.models.Len())
	for key, s := range w.models.All() {
		var p, c any
		if s.p != "" {
			p = s.p
		}
		if s.c != nil {
			c = *s.c
		}
		models[key] = map[string]any{"m": s.m, "p": p, "i": s.i, "o": s.o, "c": c, "ts": s.ts}
	}
	return map[string]any{"models": models}
}
