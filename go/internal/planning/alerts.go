package planning

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"strconv"
	"strings"
	"time"

	"kulis/internal/jsx"
)

// AlertFunc is the injected alert sink (usually notifier.Alert); its result is ignored.
type AlertFunc func(key, title, body string)

// AlertsOptions configure NewLimitAlerts. State is a previously exported state: a State / *State value or the
// generic JSON decoding of one (map[string]any); anything malformed is ignored entry by entry.
type AlertsOptions struct {
	Alert AlertFunc
	Now   func() float64
	State any
}

// InstanceState is one exported window instance.
type InstanceState struct {
	K             string    `json:"k"`
	PW            string    `json:"pw"`
	Label         string    `json:"label"`
	ResetsAt      float64   `json:"resetsAt"`
	Max           float64   `json:"max"`
	Fired         []float64 `json:"fired"`
	ResetNotified bool      `json:"resetNotified"`
	Seen          float64   `json:"seen"`
}

// State is exportState()'s JSON-safe shape.
type State struct {
	Instances []InstanceState   `json:"instances"`
	Current   map[string]string `json:"current"`
}

type instance = InstanceState

// LimitAlerts is createLimitAlerts(): Observe(limits view) and ExportState(). Not safe for concurrent use.
type LimitAlerts struct {
	alert   AlertFunc
	now     func() float64
	order   []string // instance keys, insertion order = recency
	inst    map[string]*instance
	current map[string]string
}

// NewLimitAlerts is createLimitAlerts({alert, now, state}).
func NewLimitAlerts(o AlertsOptions) *LimitAlerts {
	a := &LimitAlerts{alert: o.Alert, now: o.Now, inst: map[string]*instance{}, current: map[string]string{}}
	if a.now == nil {
		a.now = jsx.NowMs
	}
	a.load(o.State)
	return a
}

func (a *LimitAlerts) load(state any) {
	defer func() { _ = recover() }() // a bad state is ignored
	switch s := state.(type) {
	case nil:
		return
	case State, *State:
		b, err := json.Marshal(s)
		if err != nil {
			return
		}
		var g any
		if json.Unmarshal(b, &g) != nil {
			return
		}
		state = g
	}
	m, ok := state.(map[string]any)
	if !ok {
		return
	}
	list, _ := m["instances"].([]any)
	for _, raw := range list {
		x, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		k, ok1 := x["k"].(string)
		pw, ok2 := x["pw"].(string)
		resetsAt, ok3 := num(x["resetsAt"])
		if !ok1 || !ok2 || !ok3 || !Fin(resetsAt) {
			continue
		}
		label := pw
		if l, ok := x["label"].(string); ok {
			label = jsx.Head(l, 80)
		}
		maxV := 0.0
		if v, ok := num(x["max"]); ok && Fin(v) {
			maxV = v
		}
		fired := []float64{}
		if fl, ok := x["fired"].([]any); ok {
			for _, l := range fl {
				if v, ok := num(l); ok && isLevel(v) {
					fired = append(fired, v)
				}
			}
		}
		seen := 0.0
		if v, ok := num(x["seen"]); ok && Fin(v) {
			seen = v
		}
		// A window that reset long before this start (the app was off) is old news: no notice for it.
		rn := truthy(x["resetNotified"]) || a.now()-resetsAt > staleResetMs
		a.set(k, &instance{K: k, PW: pw, Label: label, ResetsAt: resetsAt, Max: maxV, Fired: fired, ResetNotified: rn, Seen: seen})
	}
	if cur, ok := m["current"].(map[string]any); ok {
		for pw, kv := range cur {
			if k, ok := kv.(string); ok {
				if _, has := a.inst[k]; has {
					a.current[pw] = k
				}
			}
		}
	}
}

func isLevel(v float64) bool {
	for _, l := range AlertLevels {
		if v == l {
			return true
		}
	}
	return false
}

// set inserts or moves k to the most recent position.
func (a *LimitAlerts) set(k string, in *instance) {
	if _, ok := a.inst[k]; ok {
		a.remove(k)
	}
	a.inst[k] = in
	a.order = append(a.order, k)
}

func (a *LimitAlerts) remove(k string) {
	delete(a.inst, k)
	for i, x := range a.order {
		if x == k {
			a.order = append(a.order[:i], a.order[i+1:]...)
			break
		}
	}
}

func (a *LimitAlerts) fire(key, title, body string) {
	defer func() { _ = recover() }() // alerting is best-effort
	if a.alert != nil {
		a.alert(key, title, body)
	}
}

func (a *LimitAlerts) prune() {
	for len(a.order) > maxInstances {
		k := a.order[0]
		in := a.inst[k]
		a.remove(k)
		if a.current[in.PW] == k {
			delete(a.current, in.PW)
		}
	}
}

func secs(ms float64) float64 { return float64(JSRound(ms/1000) * 1000) }

// Observe is observe(payload): payload is the limits view ({providers:[{id,label,windows:[...]}]}) as
// map[string]any (or any value that JSON-encodes to that shape).
func (a *LimitAlerts) Observe(payload any) {
	t := a.now()
	for _, pv := range listOf(field(payload, "providers")) {
		p, ok := asMap(pv)
		if !ok {
			continue
		}
		for _, wv := range listOf(p["windows"]) {
			func() {
				defer func() { _ = recover() }() // one odd window must not stop the others
				w, ok := asMap(wv)
				if !ok {
					return
				}
				a.observeWindow(p, w, t)
			}()
		}
	}
	a.prune()
}

func (a *LimitAlerts) observeWindow(p, w map[string]any, t float64) {
	used, okU := num(w["usedPct"])
	reset, okR := num(w["resetsAt"])
	pid, okP := p["id"].(string)
	wid, okW := w["id"].(string)
	if !okU || !Fin(used) || !okR || !Fin(reset) || !okP || !okW {
		return
	}
	estimated := w["estimated"] == true || w["source"] == "estimated"
	if estimated && !calibrated(w) {
		return
	}
	pw := pid + "|" + wid
	k := pw + "|" + JSNumber(secs(reset))
	if cur := a.inst[a.current[pw]]; cur != nil && math.Abs(cur.ResetsAt-reset) < instanceTolMs {
		k = cur.K
	}
	label := labelOf(p["label"], pid) + " " + labelOf(w["label"], wid)
	if prevKey := a.current[pw]; prevKey != "" && prevKey != k {
		if prev := a.inst[prevKey]; prev != nil && prev.Max >= AlertLevels[0] && !prev.ResetNotified {
			prev.ResetNotified = true
			a.fire("limit-reset:"+prevKey, prev.Label+" limit reset",
				"The "+prev.Label+" window reset after reaching "+JSNumber(JSRound(prev.Max))+"%. Full capacity is available again.")
		}
	}
	in := a.inst[k]
	if in == nil {
		in = &instance{K: k, PW: pw, Label: label, ResetsAt: secs(reset), Max: 0, Fired: []float64{}, Seen: t}
	}
	a.set(k, in)
	a.current[pw] = k
	in.Label = label
	if used > in.Max {
		in.Max = used
	}
	var crossed []float64
	for _, l := range AlertLevels {
		if used >= l && !containsF(in.Fired, l) {
			crossed = append(crossed, l)
		}
	}
	if len(crossed) == 0 {
		return
	}
	top := crossed[len(crossed)-1]
	resetText := ""
	if math.Abs(reset) <= 8.64e15 {
		resetText = "; resets " + isoMinute(reset) + " UTC"
	}
	about, est := "", ""
	if estimated {
		about, est = "about ", " (estimated)"
	}
	body := label + " is " + about + JSNumber(JSRound(used)) + "% used" + est + resetText + "."
	in.Fired = append(in.Fired, crossed...)
	a.fire("limit:"+k+":"+JSNumber(top), label+" at "+JSNumber(top)+"%"+est, body)
}

// isoMinute is new Date(ms).toISOString().slice(0, 16).replace('T', ' ').
func isoMinute(ms float64) string {
	tm := time.UnixMilli(int64(ms)).UTC()
	y := tm.Year()
	var ys string
	switch {
	case y >= 0 && y <= 9999:
		ys = fmt.Sprintf("%04d", y)
	case y < 0:
		ys = fmt.Sprintf("-%06d", -y)
	default:
		ys = fmt.Sprintf("+%06d", y)
	}
	s := ys + tm.Format("-01-02T15:04")
	return strings.Replace(jsx.Head(s, 16), "T", " ", 1)
}

func calibrated(w map[string]any) bool {
	if v, ok := num(w["usedPct"]); ok && Fin(v) {
		return true
	}
	if w["calibrated"] == true || truthy(w["projection"]) {
		return true
	}
	if pl, ok := asMap(w["planning"]); ok {
		if v, ok := num(pl["remainingUsd"]); ok && Fin(v) {
			return true
		}
	}
	return false
}

// ExportState is exportState(): pruned, JSON-safe.
func (a *LimitAlerts) ExportState() State {
	a.prune()
	s := State{Instances: make([]InstanceState, 0, len(a.order)), Current: map[string]string{}}
	for _, k := range a.order {
		in := *a.inst[k]
		in.Fired = append([]float64{}, in.Fired...)
		s.Instances = append(s.Instances, in)
	}
	for pw, k := range a.current {
		s.Current[pw] = k
	}
	return s
}

func containsF(xs []float64, v float64) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}

func labelOf(v any, fallback string) string {
	switch x := v.(type) {
	case nil:
		return fallback
	case string:
		return x
	case float64:
		return JSNumber(x)
	case bool:
		return strconv.FormatBool(x)
	}
	return fmt.Sprint(v)
}

// ---- generic view helpers ---------------------------------------------------------------------------------

func field(v any, k string) any {
	m, ok := asMap(v)
	if !ok {
		return nil
	}
	return m[k]
}

func asMap(v any) (map[string]any, bool) {
	switch m := v.(type) {
	case map[string]any:
		return m, m != nil
	case nil:
		return nil, false
	}
	// Structs and typed maps: go through JSON once.
	b, err := json.Marshal(v)
	if err != nil {
		return nil, false
	}
	var m map[string]any
	if json.Unmarshal(b, &m) != nil || m == nil {
		return nil, false
	}
	return m, true
}

func listOf(v any) []any {
	switch l := v.(type) {
	case []any:
		return l
	case []map[string]any:
		out := make([]any, len(l))
		for i, x := range l {
			out[i] = x
		}
		return out
	case nil:
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var out []any
	if json.Unmarshal(b, &out) != nil {
		return nil
	}
	return out
}

func num(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case int32:
		return float64(x), true
	case *float64:
		if x != nil {
			return *x, true
		}
	case *int64:
		if x != nil {
			return float64(*x), true
		}
	case *int:
		if x != nil {
			return float64(*x), true
		}
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	}
	return 0, false
}

func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	case int:
		return x != 0
	case int64:
		return x != 0
	case *float64:
		return x != nil && *x != 0 && !math.IsNaN(*x)
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Ptr, reflect.Map, reflect.Slice, reflect.Interface, reflect.Func:
		return !rv.IsNil()
	}
	return true
}
