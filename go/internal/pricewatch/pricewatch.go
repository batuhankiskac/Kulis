// Package pricewatch is the port of src/core/price-watch.js: it watches model price snapshots (input/output USD
// per million tokens) and reports changes. Persisted as history.json's `prices` key
// ({models:{"<provider>|<model>": {m,p,i,o,c,ts}}}).
//
// Invariants (same as the JS):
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
	"strings"
	"unicode"

	"kulis/internal/jsx"
)

const (
	defaultMaxModels = 200
	modelMax         = 120
	providerMax      = 80
	eps              = 1e-12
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

// clip: trimmed and cut to max UTF-16 units; "" stands for JS null.
func clip(s string, max int) string {
	s = strings.TrimFunc(s, isJSSpace)
	if s == "" {
		return ""
	}
	return jsx.Head(s, max)
}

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

// Result is observe()'s {changes, first}.
type Result struct {
	Changes []Change `json:"changes"`
	First   bool     `json:"first"`
}

type snap struct {
	key  string
	m, p string // p "" = null
	i, o float64
	c    *float64
	ts   float64
}

// Options are createPriceWatch's. MaxModels <= 0 = 200. State is a previously exported state (ExportState's map
// or its generic JSON decoding).
type Options struct {
	MaxModels int
	State     any
}

// Watch is createPriceWatch().
type Watch struct {
	capModels int
	order     []*snap // insertion order (oldest first)
	index     map[string]*snap
}

// New is createPriceWatch({maxModels, state}).
func New(o Options) *Watch {
	w := &Watch{capModels: defaultMaxModels, index: map[string]*snap{}}
	if o.MaxModels > 0 {
		w.capModels = o.MaxModels
	}
	if o.State != nil {
		w.bind(o.State)
	}
	return w
}

func nonNeg(v any) (float64, bool) {
	n, ok := num(v)
	return n, ok && n >= 0
}

func (w *Watch) bind(raw any) {
	defer func() {
		if recover() != nil {
			w.order, w.index = nil, map[string]*snap{}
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
		m := clip(ms, modelMax)
		if m == "" {
			continue
		}
		i, ok1 := nonNeg(val["i"])
		o, ok2 := nonNeg(val["o"])
		if !ok1 || !ok2 {
			continue
		}
		ps, _ := val["p"].(string)
		s := &snap{key: key, m: m, p: clip(ps, providerMax), i: i, o: o}
		if c, ok := nonNeg(val["c"]); ok {
			s.c = &c
		}
		if ts, ok := num(val["ts"]); ok {
			s.ts = ts
		}
		w.set(s)
	}
	w.prune()
}

func (w *Watch) set(s *snap) {
	if _, ok := w.index[s.key]; ok {
		w.remove(s.key)
	}
	w.order = append(w.order, s)
	w.index[s.key] = s
}

func (w *Watch) remove(key string) {
	for i, s := range w.order {
		if s.key == key {
			w.order = append(w.order[:i], w.order[i+1:]...)
			break
		}
	}
	delete(w.index, key)
}

// prune drops the oldest snapshots (oldest ts first; ties drop earlier-inserted keys first) above the cap.
func (w *Watch) prune() {
	drop := len(w.order) - w.capModels
	if drop <= 0 {
		return
	}
	rows := append([]*snap(nil), w.order...)
	sort.SliceStable(rows, func(a, b int) bool { return rows[a].ts < rows[b].ts })
	for _, s := range rows[:drop] {
		w.remove(s.key)
	}
}

// Observe is observe(rows, at): records the rows' prices at time at (epoch ms; NaN = now) and returns the changes.
// first is true when nothing was known before and nothing changed.
func (w *Watch) Observe(rows []Row, at float64) (res Result) {
	defer func() {
		if recover() != nil {
			res = Result{Changes: []Change{}}
		}
	}()
	changes := []Change{}
	hadModels := len(w.order) > 0
	t := at
	if !finite(t) {
		t = jsx.NowMs()
	}
	for _, row := range rows {
		model := clip(row.Model, modelMax)
		if model == "" {
			continue
		}
		i, o := row.InputPerM, row.OutputPerM
		if !finite(i) || i < 0 || !finite(o) || o < 0 {
			continue
		}
		provider := clip(row.Provider, providerMax)
		var c *float64
		if row.CacheReadPerM != nil && finite(*row.CacheReadPerM) && *row.CacheReadPerM >= 0 {
			v := *row.CacheReadPerM
			c = &v
		}
		key := provider + "|" + model
		if prev := w.index[key]; prev != nil && (math.Abs(prev.i-i) > eps || math.Abs(prev.o-o) > eps) {
			var pp *string
			if provider != "" {
				p := provider
				pp = &p
			}
			changes = append(changes, Change{Key: key, Model: model, Provider: pp,
				From: Rate{prev.i, prev.o}, To: Rate{i, o}})
		}
		// Refresh insertion order so the model cap evicts least recently observed rows.
		w.set(&snap{key: key, m: model, p: provider, i: i, o: o, c: c, ts: t})
		w.prune()
	}
	return Result{Changes: changes, First: !hadModels && len(changes) == 0}
}

// ExportState is exportState(): nil when empty, else {models:{key:{m,p,i,o,c,ts}}}.
func (w *Watch) ExportState() map[string]any {
	if len(w.order) == 0 {
		return nil
	}
	models := make(map[string]any, len(w.order))
	for _, s := range w.order {
		var p, c any
		if s.p != "" {
			p = s.p
		}
		if s.c != nil {
			c = *s.c
		}
		models[s.key] = map[string]any{"m": s.m, "p": p, "i": s.i, "o": s.o, "c": c, "ts": s.ts}
	}
	return map[string]any{"models": models}
}
