package budget

import (
	"math"
	"slices"
	"sort"
	"strings"

	"kulis/internal/calendar"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
)

// AlertFunc is the injected alert sink. It returns true when the alert was delivered (JS: a non-null return);
// false or a panic leaves the level unfired so it can retry.
type AlertFunc func(key, title, body string) bool

// AlertsOptions configure NewAlerts. State is a previously exported state (ExportState's map, or the generic JSON
// decoding of history.json's `budget` key); anything malformed is ignored.
type AlertsOptions struct {
	Alert AlertFunc
	Now   func() float64
	State any
	// Hidden: notices of these projects are not taken over from State.
	Hidden func(project string) bool
}

// Alerts is createBudgetAlerts(): Observe(evaluation) and ExportState(). Not safe for concurrent use.
type Alerts struct {
	alert AlertFunc
	now   func() float64
	fired ordmap.Map[string, []float64] // instance -> the levels it fired; the least recently seen instance first
}

// NewAlerts is createBudgetAlerts({alert, now, state}).
func NewAlerts(o AlertsOptions) *Alerts {
	a := &Alerts{alert: o.Alert, now: o.Now}
	if a.alert == nil {
		a.alert = func(string, string, string) bool { return false }
	}
	if a.now == nil {
		a.now = jsx.NowMs
	}
	a.load(o.State)
	if o.Hidden != nil {
		for key := range a.fired.All() {
			name, ok := strings.CutPrefix(key, "proj:")
			if i := strings.LastIndexByte(name, ':'); i >= 0 {
				name = name[:i] // the month
			}
			if ok && o.Hidden(name) {
				a.fired.Delete(key)
			}
		}
	}
	return a
}

func cleanKey(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x20 {
			continue
		}
		b.WriteRune(r)
	}
	return jsx.Head(b.String(), 200)
}

func (a *Alerts) load(state any) {
	defer func() {
		if recover() != nil {
			a.fired.Clear()
		}
	}()
	st, ok := jsx.Object(state)
	if !ok {
		return
	}
	src, ok := jsx.Object(st["instances"])
	if !ok {
		return
	}
	// JS keeps the last 200 entries in insertion order; a decoded Go map has none, so key order stands in.
	keys := make([]string, 0, len(src))
	for k := range src {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if len(keys) > maxAlertInstances {
		keys = keys[len(keys)-maxAlertInstances:]
	}
	for _, raw := range keys {
		key := cleanKey(raw)
		if key == "" {
			continue
		}
		var levels []float64
		if list, ok := src[raw].([]any); ok {
			if len(list) > 8 {
				list = list[:8]
			}
			for _, lv := range list {
				if n, ok := jsx.Finite(lv); ok {
					levels = withLevel(levels, n)
				}
			}
		} else if list, ok := src[raw].([]float64); ok {
			if len(list) > 8 {
				list = list[:8]
			}
			for _, n := range list {
				if jsx.IsFinite(n) {
					levels = withLevel(levels, n)
				}
			}
		}
		if len(levels) > 0 {
			a.fired.Renew(key, levels)
		}
	}
}

func withLevel(levels []float64, v float64) []float64 {
	if slices.Contains(levels, v) {
		return levels
	}
	return append(levels, v)
}

func (a *Alerts) fire(key, title, body string) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return a.alert(key, title, body)
}

func money(x float64) string   { return "$" + toFixed2(jsx.RoundTo(x, 100)) }
func pctText(x float64) string { return jsx.NumString(jsx.RoundTo(x, 10)) + "%" }

func (a *Alerts) consider(baseKey, label, periodPhrase string, spent, budget, pct any, warnPct, critPct float64, subject string) {
	s, ok1 := jsx.Finite(spent)
	b, ok2 := jsx.Finite(budget)
	p, ok3 := jsx.Finite(pct)
	if !ok1 || !ok2 || !ok3 {
		return
	}
	fired, _ := a.fired.Get(baseKey)
	warnCrossed := p >= warnPct && !slices.Contains(fired, warnPct)
	critCrossed := p >= critPct && !slices.Contains(fired, critPct)
	if !warnCrossed && !critCrossed {
		a.fired.Touch(baseKey)
		return
	}
	var levels []float64
	if warnCrossed {
		levels = append(levels, warnPct)
	}
	if critCrossed {
		levels = append(levels, critPct)
	}
	top := math.Inf(-1)
	for _, l := range levels {
		top = math.Max(top, l)
	}
	key := "budget:" + baseKey + ":" + jsx.NumString(top)
	who := ""
	head := label + " budget"
	if subject != "" {
		who = subject + " "
		head = subject
	}
	title := head + " " + jsx.NumString(top) + "% threshold reached"
	body := who + "spent " + money(s) + " of " + money(b) + " " + periodPhrase + " (" + pctText(p) + " used)."
	if !a.fire(key, title, body) {
		return
	}
	for _, l := range levels {
		fired = withLevel(fired, l)
	}
	a.fired.Renew(baseKey, fired)
}

// periodKeys are the labels of the local day, of its ISO week (the Monday) and of its month.
func periodKeys(t float64) (day, week, month string) {
	d, _ := calendar.Day(t)
	day = calendar.Label(d)
	monday := d - int64(calendar.Weekday(d)+6)%7
	return day, calendar.Label(monday), day[:len("2006-01")]
}

// Observe is observe(evaluation, at): evaluation is Evaluate's result (or its generic JSON form); at NaN = now().
// Best effort: never panics.
func (a *Alerts) Observe(evaluation any, at float64) {
	defer func() { _ = recover() }()
	ev, ok := jsx.Object(evaluation)
	if !ok {
		return
	}
	t := at
	if !jsx.IsFinite(t) {
		t = a.now()
	}
	if !jsx.IsFinite(t) || math.Abs(t) > calendar.MaxMs {
		return
	}
	warnPct := DefaultWarnPct
	if n, ok := jsx.Finite(ev["warnPct"]); ok {
		warnPct = n
	}
	critPct := DefaultCritPct
	if n, ok := jsx.Finite(ev["critPct"]); ok {
		critPct = n
	}
	wins, _ := jsx.Object(ev["windows"])
	day, week, month := periodKeys(t)
	check := func(wv any, baseKey, label, phrase string) {
		w, ok := jsx.Object(wv)
		if !ok || w["budgetUsd"] == nil || w["usedPct"] == nil {
			return
		}
		a.consider(baseKey, label, phrase, w["spentUsd"], w["budgetUsd"], w["usedPct"], warnPct, critPct, "")
	}
	check(field(wins, "today"), "day:"+day, "Daily", "today")
	check(field(wins, "d7"), "week:"+week, "Weekly", "in the last 7 days")
	check(field(wins, "d30"), "month:"+month, "Monthly", "in the last 30 days")
	if list, ok := ev["projects"].([]any); ok {
		for _, pv := range list {
			p, ok := jsx.Object(pv)
			if !ok {
				continue
			}
			name, ok := p["name"].(string)
			if !ok || name == "" {
				continue
			}
			if p["budgetUsd"] == nil || p["usedPct"] == nil {
				continue
			}
			name = jsx.Head(name, 120)
			a.consider("proj:"+name+":"+month, "Project", "in the last 30 days", p["spentUsd"], p["budgetUsd"], p["usedPct"], warnPct, critPct, `Project "`+name+`":`)
		}
	}
	a.fired.Trim(maxAlertInstances)
}

// ExportState is exportState(): nil when nothing fired, else {v:1, instances:{key:[levels ascending]}}.
func (a *Alerts) ExportState() map[string]any {
	a.fired.Trim(maxAlertInstances)
	if a.fired.Len() == 0 {
		return nil
	}
	out := make(map[string]any, a.fired.Len())
	for key, fired := range a.fired.All() {
		levels := append([]float64(nil), fired...)
		sort.Float64s(levels)
		l := make([]any, len(levels))
		for i, v := range levels {
			l[i] = v
		}
		out[key] = l
	}
	return map[string]any{"v": 1.0, "instances": out}
}
