package budget

import (
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"kulis/internal/jsx"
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

type instance struct {
	key   string
	fired []float64 // insertion-ordered set
}

func (in *instance) has(v float64) bool {
	for _, f := range in.fired {
		if f == v {
			return true
		}
	}
	return false
}

func (in *instance) add(v float64) {
	if !in.has(v) {
		in.fired = append(in.fired, v)
	}
}

// Alerts is createBudgetAlerts(): Observe(evaluation) and ExportState(). Not safe for concurrent use.
type Alerts struct {
	alert AlertFunc
	now   func() float64
	order []*instance // insertion order = recency (oldest first)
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
		a.order = slices.DeleteFunc(a.order, func(in *instance) bool {
			name, ok := strings.CutPrefix(in.key, "proj:")
			if i := strings.LastIndexByte(name, ':'); i >= 0 {
				name = name[:i] // the month
			}
			return ok && o.Hidden(name)
		})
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
			a.order = nil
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
		in := &instance{key: key}
		if list, ok := src[raw].([]any); ok {
			if len(list) > 8 {
				list = list[:8]
			}
			for _, lv := range list {
				if n, ok := jsx.Finite(lv); ok {
					in.add(n)
				}
			}
		} else if list, ok := src[raw].([]float64); ok {
			if len(list) > 8 {
				list = list[:8]
			}
			for _, n := range list {
				if jsx.IsFinite(n) {
					in.add(n)
				}
			}
		}
		if len(in.fired) > 0 {
			a.remove(key)
			a.order = append(a.order, in)
		}
	}
}

func (a *Alerts) find(key string) (*instance, int) {
	for i, in := range a.order {
		if in.key == key {
			return in, i
		}
	}
	return nil, -1
}

func (a *Alerts) remove(key string) {
	if _, i := a.find(key); i >= 0 {
		a.order = append(a.order[:i], a.order[i+1:]...)
	}
}

func (a *Alerts) prune() {
	if n := len(a.order) - maxAlertInstances; n > 0 {
		a.order = append(a.order[:0:0], a.order[n:]...)
	}
}

func (a *Alerts) fire(key, title, body string) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return a.alert(key, title, body)
}

// touch moves key to the most recent position, creating it when missing.
func (a *Alerts) touch(key string) *instance {
	in, i := a.find(key)
	if i >= 0 {
		a.order = append(a.order[:i], a.order[i+1:]...)
	} else {
		in = &instance{key: key}
	}
	a.order = append(a.order, in)
	return in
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
	fired, _ := a.find(baseKey)
	warnCrossed := p >= warnPct && !(fired != nil && fired.has(warnPct))
	critCrossed := p >= critPct && !(fired != nil && fired.has(critPct))
	if !warnCrossed && !critCrossed {
		if fired != nil {
			a.touch(baseKey)
		}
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
	set := a.touch(baseKey)
	for _, l := range levels {
		set.add(l)
	}
}

func pad2(n int) string {
	if n < 10 {
		return "0" + strconv.Itoa(n)
	}
	return strconv.Itoa(n)
}

func localTime(t float64) time.Time { return time.UnixMilli(int64(math.Trunc(t))).In(time.Local) }

func ymd(d time.Time) string {
	return strconv.Itoa(d.Year()) + "-" + pad2(int(d.Month())) + "-" + pad2(d.Day())
}

func dayKey(t float64) string { return ymd(localTime(t)) }
func monthKey(t float64) string {
	d := localTime(t)
	return strconv.Itoa(d.Year()) + "-" + pad2(int(d.Month()))
}
func weekKey(t float64) string {
	d := localTime(t)
	offset := (int(d.Weekday()) + 6) % 7 // Monday = 0
	return ymd(time.Date(d.Year(), d.Month(), d.Day()-offset, 12, 0, 0, 0, time.Local))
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
	if !jsx.IsFinite(t) || math.Abs(t) > 8.64e15 {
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
	day, week, month := dayKey(t), weekKey(t), monthKey(t)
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
	a.prune()
}

// ExportState is exportState(): nil when nothing fired, else {v:1, instances:{key:[levels ascending]}}.
func (a *Alerts) ExportState() map[string]any {
	a.prune()
	if len(a.order) == 0 {
		return nil
	}
	out := make(map[string]any, len(a.order))
	for _, in := range a.order {
		levels := append([]float64(nil), in.fired...)
		sort.Float64s(levels)
		l := make([]any, len(levels))
		for i, v := range levels {
			l[i] = v
		}
		out[in.key] = l
	}
	return map[string]any{"v": 1.0, "instances": out}
}
