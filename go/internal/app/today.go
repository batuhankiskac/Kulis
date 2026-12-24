package app

import (
	"math"
	"net/url"
	"regexp"
	"strings"

	"kulis/internal/dayfeed"
	"kulis/internal/jsx"
)

func (a *App) todayView(url.Values) any {
	at := jsx.NowMs()
	// The first call decides what is not new, so it must see every session: not during the first scan (R101-C1).
	if a.ready {
		a.feed.Observe(a.store.List(), at)
	}
	snap := a.feed.Snapshot(at)
	sv := a.statsNow()
	w, _ := getMap(sv["windows"], "today")
	bw, _ := getMap(sv["byWindow"], "today")
	tok, _ := getMap(w, "tokens")
	topOf := func(v any) any {
		rows, ok := v.([]any)
		if !ok {
			return nil
		}
		for _, r := range rows {
			m, _ := r.(map[string]any)
			name, _ := m["name"].(string)
			if name != "" {
				if tk, _ := getMap(m, "tokens"); num(fnum(tk["total"])) > 0 {
					return name
				}
			}
		}
		for _, r := range rows {
			m, _ := r.(map[string]any)
			if name, _ := m["name"].(string); name != "" {
				return name
			}
		}
		return nil
	}
	out := make(map[string]any, len(snap)+2)
	for k, v := range snap {
		out[k] = v
	}
	out["totals"] = map[string]any{
		"sessions": num(fnum(w["sessions"])),
		"tokens": map[string]any{"in": num(fnum(tok["in"])), "out": num(fnum(tok["out"])), "cacheRead": num(fnum(tok["cacheRead"])),
			"cacheWrite": num(fnum(tok["cacheWrite"])), "total": num(fnum(tok["total"]))},
		"apiEquivalentUsd": w["apiEquivalentUsd"], "billedUsd": w["billedUsd"], "partial": w["partial"] == true,
	}
	out["top"] = map[string]any{"model": topOf(bw["model"]), "harness": topOf(bw["harness"]), "project": topOf(bw["project"])}
	return out
}

func getMap(v any, k string) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	if !ok {
		return nil, false
	}
	r, ok := m[k].(map[string]any)
	return r, ok
}

func fnum(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	}
	return 0
}

func num(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

// alertNote: conflict / stuck / limit / budget / price notices through the notifier (never before MarkReady).
func (a *App) alertNote(key, title, body string) bool {
	n := a.notifier.Alert(key, a.red.Str(title), a.red.Str(body))
	if n == nil {
		return false
	}
	kind := strings.SplitN(key, ":", 2)[0]
	kind = nonKind.ReplaceAllString(kind, "")
	if len(kind) > 24 {
		kind = kind[:24]
	}
	if kind == "" {
		kind = "alert"
	}
	at := jsx.NowMs()
	a.feed.AddAlert(dayfeed.Alert{Kind: kind, Level: "warn", At: &at})
	frame := map[string]any{"id": n["key"], "level": "warn", "native": false}
	for k, v := range n {
		frame[k] = v
	}
	a.emit("notify", frame)
	return true
}

var nonKind = regexp.MustCompile(`[^a-zA-Z0-9_-]`)
