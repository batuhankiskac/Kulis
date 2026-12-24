package app

import (
	"math"
	"math/big"
	"net/url"
	"slices"
	"strings"

	"kulis/internal/costs"
	"kulis/internal/extras"
	"kulis/internal/jsx"
	"kulis/internal/pricewatch"
	"kulis/internal/pricing"
)

// priceState is the models that have no bundled price.
type priceState struct {
	fallbackOrder []seenModel // models priced only by the OpenRouter/demo fallback, first-seen order
	fallbackSet   map[seenModel]bool
	seenOrder     []seenModel                       // models seen unpriced or fallback-priced (persisted in history `net`)
	seenBy        map[seenModel]map[string]struct{} // sessions behind both lists (only with hidden.json)
}

type seenModel struct{ model, provider string }

const fallbackPricedMax = 200

// notePriced records the models that are fallback-priced or unpriced.
func (a *App) notePriced(sid, model, provider string, p pricing.Price) {
	l := a.prices
	if model == "" {
		return
	}
	k := seenModel{model, provider}
	if a.hide.Active() && (p.Basis == "unpriced" || p.Source == "openrouter") {
		if l.seenBy[k] == nil {
			if l.seenBy == nil {
				l.seenBy = map[seenModel]map[string]struct{}{}
			}
			l.seenBy[k] = map[string]struct{}{}
		}
		l.seenBy[k][sid] = struct{}{}
	}
	if p.Source == "openrouter" && len(l.fallbackOrder) < fallbackPricedMax && !l.fallbackSet[k] {
		l.fallbackSet[k] = true
		l.fallbackOrder = append(l.fallbackOrder, k)
	}
	if (p.Basis == "unpriced" || p.Source == "openrouter") && len(l.seenOrder) < 200 {
		found := false
		for _, s := range l.seenOrder {
			if s == k {
				found = true
				break
			}
		}
		if !found {
			l.seenOrder = append(l.seenOrder, k)
		}
	}
}

// ForgetSession drops the models that only this session has used from the lists of models without a bundled price
// (R100-B8).
func (l *priceState) ForgetSession(sid string) {
	for k, sids := range l.seenBy {
		if _, ok := sids[sid]; !ok {
			continue
		}
		delete(sids, sid)
		if len(sids) > 0 {
			continue
		}
		delete(l.seenBy, k)
		delete(l.fallbackSet, k)
		same := func(m seenModel) bool { return m == k }
		l.fallbackOrder = slices.DeleteFunc(l.fallbackOrder, same)
		l.seenOrder = slices.DeleteFunc(l.seenOrder, same)
	}
}

func (a *App) fallbackPricedView() []any {
	out := []any{}
	for _, k := range a.prices.fallbackOrder {
		out = append(out, map[string]any{"model": k.model, "provider": jsx.StrOrNull(k.provider), "source": "openrouter"})
	}
	return out
}

// netState is history.json `net`: the OpenRouter cache for the models seen without a bundled price.
func (a *App) netState() map[string]any {
	if a.net.openrouter == nil {
		return nil
	}
	seen := make([]extras.Seen, 0, len(a.prices.seenOrder))
	for _, k := range a.prices.seenOrder {
		seen = append(seen, extras.Seen{Model: k.model, Provider: k.provider})
	}
	c := a.net.openrouter.ExportCache(seen)
	if c == nil {
		return nil
	}
	if f, ok := c["fetchedAt"].(float64); !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	if p, ok := c["prices"].(map[string]any); !ok || len(p) == 0 {
		return nil
	}
	return map[string]any{"openrouter": c}
}

// repriceUnpriced re-applies usage that arrived unpriced once a fallback refresh may have made its model priceable.
// Takes a.mu.
func (a *App) repriceUnpriced() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed || a.net.openrouter == nil || a.costs.Len(costs.NoPrice) == 0 {
		return
	}
	for _, ev := range a.costs.List(costs.NoPrice) {
		s := a.store.Get(ev.SessionID)
		m, pr := a.modelOf(&ev, s), ev.Provider
		if pr == "" && s != nil {
			pr = s.Provider
		}
		if m != "" && a.net.openrouter.Lookup(m, pr) != nil {
			a.applyUsageEvent(ev, nil)
		}
	}
	a.statsMemo = nil
	a.flushDirty()
}

func (a *App) pricingView(url.Values) any {
	return map[string]any{"updated": a.table.Updated, "providers": a.table.Providers, "models": a.table.ModelsView(),
		"unpriced": a.pricer.UnpricedModels(), "fallback": a.src.fallbackStatus(), "warnings": append([]string{}, a.table.Warnings...), "overridePath": a.userFileLabel("pricing.json")}
}

// userFileLabel is the name the pages show for a file in ~/.config/kulis, nil when it is not in use.
func (a *App) userFileLabel(name string) any {
	if a.src.userFile(name) == "" {
		return nil
	}
	return "~/.config/kulis/" + name
}

func (a *App) usedPriceRows() []pricewatch.Row {
	seen := map[string]bool{}
	var rows []pricewatch.Row
	for _, s := range a.store.List() {
		if s.Model == "" {
			continue
		}
		key := s.Provider + "\x00" + s.Model
		if seen[key] {
			continue
		}
		seen[key] = true
		e := pricing.MatchModel(a.table, s.Model, s.Provider)
		if e == nil {
			continue
		}
		rows = append(rows, pricewatch.Row{Model: s.Model, Provider: s.Provider, InputPerM: e.InputPerM, OutputPerM: e.OutputPerM, CacheReadPerM: e.CacheReadPerM})
	}
	return rows
}

func (a *App) checkPrices(at float64) {
	defer a.guard("price watch")
	for _, ch := range a.priceWatch.Observe(a.usedPriceRows(), at) {
		body := ch.Model + ": input " + fmtRate(ch.From.InputPerM) + " → " + fmtRate(ch.To.InputPerM) + ", output " +
			fmtRate(ch.From.OutputPerM) + " → " + fmtRate(ch.To.OutputPerM) + " per million tokens."
		a.alertNote("price:"+ch.Key+":"+jsx.NumString(ch.To.InputPerM)+":"+jsx.NumString(ch.To.OutputPerM), "Model price changed", body)
	}
}

func fmtRate(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "—"
	}
	return "$" + jsFixed(v, 2)
}

// jsFixed is Number.prototype.toFixed: the exact binary value rounded half away from zero (Go's formatting rounds an
// exact tie to even).
func jsFixed(v float64, digits int) string {
	f := new(big.Float).SetPrec(2048).SetFloat64(v)
	scale := new(big.Float).SetPrec(2048).SetFloat64(math.Pow(10, float64(digits)))
	f.Mul(f, scale)
	half := new(big.Float).SetPrec(2048).SetFloat64(0.5)
	if f.Sign() >= 0 {
		f.Add(f, half)
	} else {
		f.Sub(f, half)
	}
	i, _ := f.Int(nil) // truncates toward zero
	s := i.String()
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	for len(s) <= digits {
		s = "0" + s
	}
	if digits > 0 {
		s = s[:len(s)-digits] + "." + s[len(s)-digits:]
	}
	if neg && strings.Trim(s, "0.") != "" {
		s = "-" + s
	}
	return s
}
