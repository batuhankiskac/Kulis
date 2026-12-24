package budget

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"kulis/internal/calendar"
	"kulis/internal/jsx"
)

func f(v float64) *float64 { return &v }

func get(m any, path ...string) any {
	cur := m
	for _, p := range path {
		mm, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mm[p]
	}
	return cur
}

func eq(t *testing.T, got, want any, msg ...string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func roundTrip(v any) any {
	b, _ := json.Marshal(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func TestNormalizeValid(t *testing.T) {
	c, w := NormalizeConfig(map[string]any{
		"dailyUsd": 5.0, "weeklyUsd": 20.0, "monthlyUsd": 100.0, "projects": map[string]any{"alpha": 12.5, "beta": 3.0},
		"warnPct": 70.0, "critPct": 120.0, "anomalyFactor": 3.0, "extra": "ignored",
	})
	eq(t, w, []string{})
	eq(t, *c.DailyUsd, 5.0)
	eq(t, *c.WeeklyUsd, 20.0)
	eq(t, *c.MonthlyUsd, 100.0)
	eq(t, c.Projects, map[string]float64{"alpha": 12.5, "beta": 3})
	eq(t, c.WarnPct, 70.0)
	eq(t, c.CritPct, 120.0)
	eq(t, c.AnomalyFactor, 3.0)
	empty, ew := NormalizeConfig(nil)
	eq(t, empty, DefaultConfig())
	eq(t, ew, []string{})
	eq(t, empty.Map(), map[string]any{"dailyUsd": nil, "weeklyUsd": nil, "monthlyUsd": nil, "projects": map[string]any{}, "warnPct": 80.0, "critPct": 100.0, "anomalyFactor": 2.0})
	_, w2 := NormalizeConfig(map[string]any{"dailyUsd": nil})
	eq(t, w2, []string{})
}

func TestNormalizeInvalid(t *testing.T) {
	c, w := NormalizeConfig(map[string]any{
		"dailyUsd": 0.0, "weeklyUsd": -4.0, "monthlyUsd": "lots", "warnPct": 0.0, "critPct": 5000.0, "anomalyFactor": 1.0,
		"projects": map[string]any{"good": 10.0, "zero": 0.0, "neg": -1.0, "nan": math.NaN(), "text": "x"},
	})
	if c.DailyUsd != nil || c.WeeklyUsd != nil || c.MonthlyUsd != nil {
		t.Fatal("budgets should be nil")
	}
	eq(t, c.WarnPct, 80.0)
	eq(t, c.CritPct, 100.0)
	eq(t, c.AnomalyFactor, 2.0)
	eq(t, c.Projects, map[string]float64{"good": 10})
	if len(w) < 8 {
		t.Fatalf("warnings %v", w)
	}
	s, sw := NormalizeConfig(map[string]any{"warnPct": 90.0, "critPct": 60.0})
	eq(t, s.CritPct, 90.0)
	if !strings.Contains(strings.Join(sw, "|"), "critPct") {
		t.Fatal(sw)
	}
	c2, _ := NormalizeConfig(map[string]any{"anomalyFactor": math.Inf(1)})
	eq(t, c2.AnomalyFactor, 2.0)
	c3, _ := NormalizeConfig(map[string]any{"anomalyFactor": 2.5})
	eq(t, c3.AnomalyFactor, 2.5)
}

func TestNormalizeCapAndStrings(t *testing.T) {
	many := map[string]any{}
	for i := 0; i < 130; i++ {
		many["p"+itoa(i)] = float64(i + 1)
	}
	c, w := NormalizeConfig(map[string]any{"projects": many})
	eq(t, len(c.Projects), 100)
	if !strings.Contains(strings.Join(w, "|"), "capped") {
		t.Fatal(w)
	}
	fs, _ := NormalizeConfig(`{"dailyUsd":4}`)
	eq(t, *fs.DailyUsd, 4.0)
	bad, bw := NormalizeConfig("{nope")
	if bad.DailyUsd != nil || len(bw) != 1 {
		t.Fatal(bw)
	}
	_, aw := NormalizeConfig([]any{1.0, 2.0})
	eq(t, len(aw), 1)
	pc, _ := NormalizeConfig(map[string]any{"projects": []any{}})
	eq(t, pc.Projects, map[string]float64{})
}

func itoa(i int) string { return jsx.NumString(float64(i)) }

func writeConfig(t *testing.T, home, text string) {
	t.Helper()
	dir := filepath.Join(home, ".config", "kulis")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "budget.json"), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLoadQuiet(t *testing.T) {
	dir := t.TempDir()
	m := LoadConfig(LoadOptions{Home: dir})
	eq(t, m.Error, "")
	eq(t, m.Warnings, []string{})
	if m.Config.DailyUsd != nil {
		t.Fatal("daily")
	}
	n := LoadConfig(LoadOptions{})
	eq(t, n.Error, "")
	eq(t, n.Warnings, []string{})
}

func TestLoadBOMAndOverride(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "\uFEFF"+`{"dailyUsd":7,"projects":{"app":25}}`)
	r := LoadConfig(LoadOptions{Home: dir})
	eq(t, r.Error, "")
	eq(t, r.Warnings, []string{})
	eq(t, *r.Config.DailyUsd, 7.0)
	eq(t, r.Config.Projects, map[string]float64{"app": 25})
	alt := filepath.Join(dir, "alt.json")
	_ = os.WriteFile(alt, []byte(`{"monthlyUsd":30}`), 0o600)
	o := LoadConfig(LoadOptions{Home: dir, OverridePath: alt})
	eq(t, o.Error, "")
	eq(t, *o.Config.MonthlyUsd, 30.0)
	if o.Config.DailyUsd != nil {
		t.Fatal("daily")
	}
}

func TestLoadErrors(t *testing.T) {
	dir := t.TempDir()
	writeConfig(t, dir, "{bad json")
	bad := LoadConfig(LoadOptions{Home: dir})
	if bad.Error == "" || bad.Config.DailyUsd != nil || len(bad.Warnings) == 0 {
		t.Fatal(bad)
	}
	if strings.Contains(bad.Error, dir) || strings.Contains(strings.Join(bad.Warnings, " "), dir) {
		t.Fatal("path leaked")
	}
	writeConfig(t, dir, `{"dailyUsd":5,"pad":"`+strings.Repeat("x", 70*1024)+`"}`)
	huge := LoadConfig(LoadOptions{Home: dir})
	if !strings.Contains(huge.Error, "KB") {
		t.Fatal(huge.Error)
	}
	adir := filepath.Join(dir, "adir")
	_ = os.Mkdir(adir, 0o700)
	if LoadConfig(LoadOptions{OverridePath: adir}).Error == "" {
		t.Fatal("dir accepted")
	}
	link := filepath.Join(dir, "link.json")
	if os.Symlink(filepath.Join(dir, ".config", "kulis", "budget.json"), link) == nil {
		if e := LoadConfig(LoadOptions{OverridePath: link}).Error; !strings.Contains(e, "regular file") {
			t.Fatal(e)
		}
	}
	scalar := filepath.Join(dir, "scalar.json")
	_ = os.WriteFile(scalar, []byte("42"), 0o600)
	if LoadConfig(LoadOptions{OverridePath: scalar}).Error == "" {
		t.Fatal("scalar accepted")
	}
	w := LoadConfig(LoadOptions{OverridePath: "\x00bad"})
	if w.Config.DailyUsd != nil || w.Error == "" || len(w.Warnings) != 1 {
		t.Fatal(w)
	}
}

func cfg(m map[string]any) map[string]any { return m }

func TestEvaluateLevels(t *testing.T) {
	none := Evaluate(EvalOptions{Now: math.NaN()})
	eq(t, none["configured"], false)
	eq(t, get(none, "windows", "today", "level"), "none")
	eq(t, get(none, "windows", "today", "spentUsd"), nil)
	eq(t, get(none, "windows", "d7", "usedPct"), nil)
	eq(t, len(none["projects"].([]any)), 0)
	eq(t, get(none, "anomaly", "flagged"), false)

	config := cfg(map[string]any{"dailyUsd": 10.0, "weeklyUsd": 50.0, "monthlyUsd": 100.0, "projects": map[string]any{}, "warnPct": 80.0, "critPct": 100.0, "anomalyFactor": 2.0})
	r := Evaluate(EvalOptions{Config: config, Windows: map[string]any{
		"today": map[string]any{"apiEquivalentUsd": 4.0, "billedUsd": 3.0},
		"d7":    map[string]any{"apiEquivalentUsd": 40.0, "partial": true},
		"d30":   map[string]any{"apiEquivalentUsd": 120.0},
	}, Now: 1000})
	eq(t, r["configured"], true)
	eq(t, r["warnPct"], 80.0)
	eq(t, r["critPct"], 100.0)
	eq(t, get(r, "windows", "today", "usedPct"), 40.0)
	eq(t, get(r, "windows", "today", "remainingUsd"), 6.0)
	eq(t, get(r, "windows", "today", "level"), "ok")
	eq(t, get(r, "windows", "d7", "usedPct"), 80.0)
	eq(t, get(r, "windows", "d7", "partial"), true)
	eq(t, get(r, "windows", "d7", "level"), "warn")
	eq(t, get(r, "windows", "d30", "usedPct"), 120.0)
	eq(t, get(r, "windows", "d30", "level"), "over")
	eq(t, get(r, "windows", "d30", "remainingUsd"), -20.0)

	unknown := Evaluate(EvalOptions{Config: config, Windows: map[string]any{"today": map[string]any{"apiEquivalentUsd": nil}, "d7": map[string]any{}}, Now: math.NaN()})
	eq(t, get(unknown, "windows", "today", "spentUsd"), nil)
	eq(t, get(unknown, "windows", "today", "usedPct"), nil)
	eq(t, get(unknown, "windows", "today", "remainingUsd"), nil)
	eq(t, get(unknown, "windows", "today", "level"), "none")
	eq(t, get(unknown, "windows", "d7", "budgetUsd"), 50.0)
	eq(t, get(unknown, "windows", "d7", "level"), "none")

	free := Evaluate(EvalOptions{Config: map[string]any{}, Windows: map[string]any{"today": map[string]any{"apiEquivalentUsd": 9.0}}, Now: math.NaN()})
	eq(t, get(free, "windows", "today", "spentUsd"), 9.0)
	eq(t, get(free, "windows", "today", "budgetUsd"), nil)
	eq(t, get(free, "windows", "today", "usedPct"), nil)
	eq(t, get(free, "windows", "today", "level"), "none")
	eq(t, free["configured"], false)

	rounded := Evaluate(EvalOptions{Config: map[string]any{"dailyUsd": 3.0}, Windows: map[string]any{"today": map[string]any{"apiEquivalentUsd": 1.0}}, Now: math.NaN()})
	eq(t, get(rounded, "windows", "today", "usedPct"), 33.33)

	// A normalized Config works the same as the generic object.
	c, _ := NormalizeConfig(config)
	r2 := Evaluate(EvalOptions{Config: c, Windows: map[string]any{"today": map[string]any{"apiEquivalentUsd": 4.0}}, Now: 1000})
	eq(t, get(r2, "windows", "today", "usedPct"), 40.0)
}

func TestEvaluateProjects(t *testing.T) {
	r := Evaluate(EvalOptions{Config: map[string]any{"projects": map[string]any{"alpha": 10.0, "beta": 100.0, "gamma": 5.0, "delta": 20.0}}, Projects: []any{
		map[string]any{"name": "alpha", "usd": 8.0, "partial": true},
		map[string]any{"name": "beta", "usd": 105.0},
		map[string]any{"name": "unbudgeted", "usd": 999.0},
		map[string]any{"name": "alpha", "usd": 1.0},
	}, Now: math.NaN()})
	ps := r["projects"].([]any)
	var names []string
	for _, p := range ps {
		names = append(names, p.(map[string]any)["name"].(string))
	}
	eq(t, names, []string{"beta", "alpha", "delta", "gamma"})
	beta := ps[0].(map[string]any)
	eq(t, beta["usedPct"], 105.0)
	eq(t, beta["level"], "over")
	eq(t, beta["remainingUsd"], -5.0)
	eq(t, beta["partial"], false)
	alpha := ps[1].(map[string]any)
	eq(t, alpha["usedPct"], 80.0)
	eq(t, alpha["level"], "warn")
	eq(t, alpha["partial"], true)
	delta := ps[2].(map[string]any)
	eq(t, delta["spentUsd"], nil)
	eq(t, delta["usedPct"], nil)
	eq(t, delta["remainingUsd"], nil)
	eq(t, delta["level"], "none")
	eq(t, delta["budgetUsd"], 20.0)
	eq(t, r["configured"], true)
}

func win(today, d30 any) map[string]any {
	return map[string]any{"today": map[string]any{"apiEquivalentUsd": today}, "d30": map[string]any{"apiEquivalentUsd": d30}}
}

func TestEvaluateAnomaly(t *testing.T) {
	config := map[string]any{"anomalyFactor": 2.0}
	hot := Evaluate(EvalOptions{Config: config, Windows: win(10.0, 58.0), Now: math.NaN()})
	if math.Abs(get(hot, "anomaly", "baselineUsd").(float64)-48.0/29) > 1e-9 {
		t.Fatal("baseline")
	}
	if math.Abs(get(hot, "anomaly", "factor").(float64)-10/(48.0/29)) > 1e-9 {
		t.Fatal("factor")
	}
	eq(t, get(hot, "anomaly", "todayUsd"), 10.0)
	eq(t, get(hot, "anomaly", "flagged"), true)
	calm := Evaluate(EvalOptions{Config: config, Windows: win(1.0, 30.0), Now: math.NaN()})
	eq(t, get(calm, "anomaly", "flagged"), false)
	eq(t, get(calm, "anomaly", "factor"), 1.0)
	zb := Evaluate(EvalOptions{Config: config, Windows: win(5.0, 5.0), Now: math.NaN()})
	eq(t, get(zb, "anomaly", "baselineUsd"), 0.0)
	eq(t, get(zb, "anomaly", "factor"), nil)
	eq(t, get(zb, "anomaly", "flagged"), false)
	zt := Evaluate(EvalOptions{Config: config, Windows: win(0.0, 30.0), Now: math.NaN()})
	eq(t, get(zt, "anomaly", "flagged"), false)
	inv := Evaluate(EvalOptions{Config: config, Windows: win(40.0, 10.0), Now: math.NaN()})
	eq(t, get(inv, "anomaly", "baselineUsd"), nil)
	eq(t, get(inv, "anomaly", "flagged"), false)
	miss := Evaluate(EvalOptions{Config: config, Windows: win(10.0, nil), Now: math.NaN()})
	eq(t, get(miss, "anomaly", "baselineUsd"), nil)
	eq(t, get(miss, "anomaly", "factor"), nil)
	eq(t, get(miss, "anomaly", "flagged"), false)
	dis := Evaluate(EvalOptions{Config: map[string]any{"anomalyFactor": nil}, Windows: win(10.0, 580.0), Now: math.NaN()})
	eq(t, get(dis, "anomaly", "flagged"), false)
	if get(dis, "anomaly", "factor").(float64) <= 0 {
		t.Fatal("factor")
	}
	custom := Evaluate(EvalOptions{Config: map[string]any{"anomalyFactor": 10.0}, Windows: win(10.0, 58.0), Now: math.NaN()})
	eq(t, get(custom, "anomaly", "flagged"), false)
}

func local(y, m, d, h, mi int) float64 {
	return float64(time.Date(y, time.Month(m), d, h, mi, 0, 0, time.Local).UnixMilli())
}

// AT: Tuesday 2026-03-10 12:00 local -> week Monday is 2026-03-09.
var AT = local(2026, 3, 10, 12, 0)

type extra struct{ week, month, proj float64 }

func evalWith(dayPct float64, x extra) map[string]any {
	return Evaluate(EvalOptions{
		Config: map[string]any{"dailyUsd": 10.0, "weeklyUsd": 10.0, "monthlyUsd": 10.0, "projects": map[string]any{"alpha": 10.0}, "warnPct": 80.0, "critPct": 100.0},
		Windows: map[string]any{
			"today": map[string]any{"apiEquivalentUsd": dayPct / 10},
			"d7":    map[string]any{"apiEquivalentUsd": x.week / 10},
			"d30":   map[string]any{"apiEquivalentUsd": x.month / 10},
		},
		Projects: []any{map[string]any{"name": "alpha", "usd": x.proj / 10}},
		Now:      math.NaN(),
	})
}

type call struct{ k, title, body string }

func TestAlertsOncePerLevel(t *testing.T) {
	var calls []call
	a := NewAlerts(AlertsOptions{Alert: func(k, ti, b string) bool { calls = append(calls, call{k, ti, b}); return true }, Now: func() float64 { return AT }})
	day := dayKey(AT)
	a.Observe(evalWith(85, extra{}), AT)
	eq(t, len(calls), 1)
	eq(t, calls[0].k, "budget:day:"+day+":80")
	if !strings.Contains(calls[0].title, "Daily") || !strings.Contains(calls[0].body, "$8.50") || !strings.Contains(calls[0].body, "$10.00") {
		t.Fatal(calls[0])
	}
	eq(t, calls[0].title, "Daily budget 80% threshold reached")
	eq(t, calls[0].body, "spent $8.50 of $10.00 today (85% used).")
	a.Observe(evalWith(85, extra{}), AT)
	eq(t, len(calls), 1)
	a.Observe(evalWith(101, extra{}), AT)
	eq(t, len(calls), 2)
	eq(t, calls[1].k, "budget:day:"+day+":100")
	a.Observe(evalWith(150, extra{}), AT)
	eq(t, len(calls), 2)
}

func TestAlertsHighestOnly(t *testing.T) {
	var calls []string
	a := NewAlerts(AlertsOptions{Alert: func(k, _, _ string) bool { calls = append(calls, k); return true }, Now: func() float64 { return AT }})
	day := dayKey(AT)
	a.Observe(evalWith(130, extra{}), AT)
	eq(t, calls, []string{"budget:day:" + day + ":100"})
	a.Observe(evalWith(90, extra{}), AT)
	eq(t, len(calls), 1)
	eq(t, get(a.ExportState(), "instances", "day:"+day), []any{80.0, 100.0})
}

func TestAlertsRetry(t *testing.T) {
	n := 0
	mode := "null"
	a := NewAlerts(AlertsOptions{Alert: func(string, string, string) bool {
		n++
		switch mode {
		case "null":
			return false
		case "throw":
			panic("boom")
		}
		return true
	}, Now: func() float64 { return AT }})
	a.Observe(evalWith(85, extra{}), AT)
	eq(t, n, 1)
	if a.ExportState() != nil {
		t.Fatal("marked")
	}
	a.Observe(evalWith(85, extra{}), AT)
	eq(t, n, 2)
	mode = "throw"
	a.Observe(evalWith(85, extra{}), AT)
	eq(t, n, 3)
	if a.ExportState() != nil {
		t.Fatal("marked")
	}
	mode = "ok"
	a.Observe(evalWith(85, extra{}), AT)
	eq(t, n, 4)
	eq(t, get(a.ExportState(), "instances", "day:"+dayKey(AT)), []any{80.0})
}

func TestAlertsRollover(t *testing.T) {
	var calls []string
	a := NewAlerts(AlertsOptions{Alert: func(k, _, _ string) bool { calls = append(calls, k); return true }})
	nextDay := AT + 24*3600_000
	a.Observe(evalWith(85, extra{proj: 85}), AT)
	eq(t, calls, []string{"budget:day:" + dayKey(AT) + ":80", "budget:proj:alpha:" + monthKey(AT) + ":80"})
	calls = nil
	a.Observe(evalWith(85, extra{proj: 85}), nextDay)
	eq(t, calls, []string{"budget:day:" + dayKey(nextDay) + ":80"})
	calls = nil
	a.Observe(evalWith(0, extra{week: 90, month: 90}), AT)
	eq(t, calls, []string{"budget:week:2026-03-09:80", "budget:month:2026-03:80"})
	nextMon := local(2026, 3, 16, 12, 0)
	calls = nil
	a.Observe(evalWith(0, extra{week: 90, month: 90}), nextMon)
	eq(t, calls, []string{"budget:week:2026-03-16:80"})
	nextMonth := local(2026, 4, 1, 12, 0)
	calls = nil
	a.Observe(evalWith(0, extra{week: 90, month: 90, proj: 90}), nextMonth)
	eq(t, calls, []string{"budget:week:" + weekKey(nextMonth) + ":80", "budget:month:2026-04:80", "budget:proj:alpha:2026-04:80"})
	eq(t, weekKey(nextMonth), "2026-03-30")
}

func TestAlertsStateRoundTrip(t *testing.T) {
	var calls []string
	alert := func(k, _, _ string) bool { calls = append(calls, k); return true }
	now := func() float64 { return AT }
	first := NewAlerts(AlertsOptions{Alert: alert, Now: now})
	first.Observe(evalWith(105, extra{week: 85}), AT)
	st := first.ExportState()
	eq(t, st["v"], 1.0)
	lv := get(st, "instances", "day:"+dayKey(AT)).([]any)
	if !reflect.DeepEqual(lv, []any{80.0, 100.0}) {
		t.Fatal(lv)
	}
	calls = nil
	second := NewAlerts(AlertsOptions{Alert: alert, Now: now, State: roundTrip(st)})
	second.Observe(evalWith(105, extra{week: 85}), AT)
	eq(t, len(calls), 0)
	// The un-round-tripped export works too.
	third := NewAlerts(AlertsOptions{Alert: alert, Now: now, State: st})
	third.Observe(evalWith(105, extra{week: 85}), AT)
	eq(t, len(calls), 0)

	mal := NewAlerts(AlertsOptions{Alert: alert, Now: now, State: map[string]any{"v": 1.0, "instances": map[string]any{
		"bad": "x", "good": []any{80.0, "nope", nil}, "": []any{100.0}, "day:" + dayKey(AT): []any{80.0},
	}}})
	mal.Observe(evalWith(85, extra{}), AT)
	eq(t, len(calls), 0)
	s := NewAlerts(AlertsOptions{State: map[string]any{"instances": 5.0}})
	s.Observe(evalWith(85, extra{}), AT)
	s.Observe(nil, math.NaN())
	if NewAlerts(AlertsOptions{}).ExportState() != nil {
		t.Fatal("empty state")
	}
}

func TestAlertsBounded(t *testing.T) {
	a := NewAlerts(AlertsOptions{Alert: func(string, string, string) bool { return true }})
	for i := 0; i < 205; i++ {
		a.Observe(evalWith(85, extra{}), local(2026, 3, 10+i, 12, 0))
	}
	inst := a.ExportState()["instances"].(map[string]any)
	eq(t, len(inst), 200)
	if _, ok := inst["day:"+dayKey(AT)]; ok {
		t.Fatal("oldest not pruned")
	}
}

// ---------------------------------------------------------------- projection (original JS test budget-projection)

var CONFIG = map[string]any{"dailyUsd": 10.0, "weeklyUsd": 50.0, "monthlyUsd": 100.0, "warnPct": 80.0, "critPct": 100.0, "anomalyFactor": 2.0}

func dayFractionOf(t float64) float64 {
	d := time.UnixMilli(int64(t))
	start := float64(time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, time.Local).UnixMilli())
	end := float64(time.Date(d.Year(), d.Month(), d.Day()+1, 0, 0, 0, 0, time.Local).UnixMilli())
	return (t - start) / (end - start)
}

func near(t *testing.T, a, b, eps float64) {
	t.Helper()
	if math.Abs(a-b) > eps {
		t.Fatalf("%v != %v", a, b)
	}
}

func usd(v any) map[string]any { return map[string]any{"apiEquivalentUsd": v} }

func TestProjectionDayFraction(t *testing.T) {
	at := local(2026, 6, 15, 12, 0)
	r := Evaluate(EvalOptions{Config: map[string]any{}, Windows: map[string]any{"today": usd(0.0), "d7": usd(0.0), "d30": usd(0.0)}, Now: at})
	eq(t, get(r, "projection", "generatedAt"), at)
	near(t, get(r, "projection", "dayFraction").(float64), 0.5, 1e-6)
	mid := local(2026, 6, 15, 0, 0)
	m := Evaluate(EvalOptions{Config: map[string]any{}, Windows: map[string]any{}, Now: mid})
	eq(t, get(m, "projection", "dayFraction"), 0.0)
	eq(t, get(m, "projection", "daily", "projectedEodUsd"), nil)
	past := local(2020, 1, 1, 12, 0)
	p := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"today": usd(4.0)}, Now: past})
	eq(t, get(p, "projection", "generatedAt"), past)
	near(t, get(p, "projection", "dayFraction").(float64), 0.5, 1e-6)
	eq(t, get(p, "projection", "daily", "projectedEodUsd"), 8.0)
}

func TestProjectionDailyEOD(t *testing.T) {
	at := local(2026, 6, 15, 6, 0)
	r := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"today": usd(5.0), "d7": map[string]any{}, "d30": map[string]any{}}, Now: at})
	eq(t, get(r, "projection", "dayFraction"), dayFractionOf(at))
	eq(t, get(r, "projection", "daily", "spentUsd"), 5.0)
	eq(t, get(r, "projection", "daily", "projectedEodUsd"), 20.0)
	eq(t, get(r, "projection", "daily", "budgetUsd"), 10.0)
	eq(t, get(r, "projection", "daily", "projectedOverBudget"), true)
	eq(t, get(r, "projection", "daily", "remainingUsd"), 5.0)
	early := local(2026, 6, 15, 0, 30)
	e := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"today": usd(5.0)}, Now: early})
	eq(t, get(e, "projection", "daily", "spentUsd"), 5.0)
	eq(t, get(e, "projection", "daily", "projectedEodUsd"), nil)
	eq(t, get(e, "projection", "daily", "projectedOverBudget"), nil)
	eq(t, get(e, "projection", "daily", "remainingUsd"), 5.0)
	later := local(2026, 6, 15, 1, 13)
	l := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"today": usd(5.0)}, Now: later})
	near(t, get(l, "projection", "daily", "projectedEodUsd").(float64), 5/dayFractionOf(later), 1e-4)
}

func TestProjectionUnknown(t *testing.T) {
	at := local(2026, 6, 15, 12, 0)
	r := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"today": usd(nil), "d7": map[string]any{}, "d30": usd(nil)}, Now: at})
	for _, p := range [][]string{
		{"daily", "spentUsd"}, {"daily", "projectedEodUsd"}, {"daily", "projectedOverBudget"}, {"daily", "remainingUsd"},
		{"next7d", "paceUsd"}, {"next7d", "projectedUsd"}, {"next7d", "projectedOverBudget"},
		{"next30d", "paceUsd"}, {"next30d", "projectedUsd"}, {"next30d", "projectedOverBudget"}, {"next30d", "daysToBudget"}, {"next30d", "hitsBudgetAt"},
	} {
		eq(t, get(r, append([]string{"projection"}, p...)...), nil, p...)
	}
	if _, ok := get(r, "projection", "dayFraction").(float64); !ok {
		t.Fatal("dayFraction")
	}
	_ = Evaluate(EvalOptions{Config: nil, Windows: nil, Projects: nil, Now: at})
	bad := Evaluate(EvalOptions{Config: nil, Windows: "nope", Now: math.NaN()})
	eq(t, get(bad, "projection", "daily", "projectedEodUsd"), nil)
	eq(t, get(bad, "projection", "next30d", "hitsBudgetAt"), nil)
}

func TestProjectionPartial(t *testing.T) {
	at := local(2026, 6, 15, 6, 0)
	pw := func(v float64) map[string]any { return map[string]any{"apiEquivalentUsd": v, "partial": true} }
	r := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"today": pw(2), "d7": pw(70), "d30": pw(40)}, Now: at})
	eq(t, get(r, "projection", "daily", "spentUsd"), 2.0)
	eq(t, get(r, "projection", "daily", "projectedEodUsd"), nil)
	eq(t, get(r, "projection", "daily", "projectedOverBudget"), nil)
	eq(t, get(r, "projection", "daily", "remainingUsd"), 8.0)
	eq(t, get(r, "projection", "next7d", "paceUsd"), nil)
	eq(t, get(r, "projection", "next7d", "projectedUsd"), nil)
	eq(t, get(r, "projection", "next30d", "projectedUsd"), nil)
	eq(t, get(r, "projection", "next30d", "daysToBudget"), nil)
	eq(t, get(r, "projection", "next30d", "hitsBudgetAt"), nil)
	eq(t, get(r, "projection", "next30d", "remainingUsd"), 60.0)
	over := Evaluate(EvalOptions{Config: CONFIG, Windows: map[string]any{"d7": usd(70.0), "d30": pw(130)}, Now: at})
	eq(t, get(over, "projection", "next30d", "daysToBudget"), 0.0)
	eq(t, get(over, "projection", "next30d", "hitsBudgetAt"), at)
}

func TestProjectionNoBudgets(t *testing.T) {
	at := local(2026, 6, 15, 6, 0)
	r := Evaluate(EvalOptions{Config: map[string]any{}, Windows: map[string]any{"today": usd(5.0), "d7": usd(70.0), "d30": usd(400.0)}, Now: at})
	eq(t, get(r, "projection", "daily", "projectedEodUsd"), 20.0)
	eq(t, get(r, "projection", "daily", "budgetUsd"), nil)
	eq(t, get(r, "projection", "daily", "projectedOverBudget"), nil)
	eq(t, get(r, "projection", "daily", "remainingUsd"), nil)
	eq(t, get(r, "projection", "next7d", "paceUsd"), 10.0)
	eq(t, get(r, "projection", "next7d", "projectedUsd"), 70.0)
	eq(t, get(r, "projection", "next7d", "budgetUsd"), nil)
	eq(t, get(r, "projection", "next7d", "projectedOverBudget"), nil)
	eq(t, get(r, "projection", "next7d", "remainingUsd"), nil)
	eq(t, get(r, "projection", "next30d", "projectedUsd"), 300.0)
	eq(t, get(r, "projection", "next30d", "projectedOverBudget"), nil)
	eq(t, get(r, "projection", "next30d", "daysToBudget"), nil)
	eq(t, get(r, "projection", "next30d", "hitsBudgetAt"), nil)
}

func TestProjectionPace(t *testing.T) {
	at := local(2026, 6, 15, 12, 0)
	r := Evaluate(EvalOptions{Config: map[string]any{"weeklyUsd": 100.0, "monthlyUsd": 250.0}, Windows: map[string]any{"d7": usd(35.0), "d30": usd(90.0)}, Now: at})
	eq(t, get(r, "projection", "next7d", "paceUsd"), 5.0)
	eq(t, get(r, "projection", "next7d", "projectedUsd"), 35.0)
	eq(t, get(r, "projection", "next7d", "projectedOverBudget"), false)
	eq(t, get(r, "projection", "next7d", "remainingUsd"), 65.0)
	eq(t, get(r, "projection", "next30d", "paceUsd"), 5.0)
	eq(t, get(r, "projection", "next30d", "projectedUsd"), 150.0)
	eq(t, get(r, "projection", "next30d", "projectedOverBudget"), false)
	eq(t, get(r, "projection", "next30d", "remainingUsd"), 160.0)
	z := Evaluate(EvalOptions{Config: map[string]any{"weeklyUsd": 100.0, "monthlyUsd": 100.0}, Windows: map[string]any{"d7": usd(0.0), "d30": usd(20.0)}, Now: at})
	eq(t, get(z, "projection", "next7d", "paceUsd"), 0.0)
	eq(t, get(z, "projection", "next7d", "projectedUsd"), 0.0)
	eq(t, get(z, "projection", "next30d", "projectedUsd"), 0.0)
	eq(t, get(z, "projection", "next30d", "daysToBudget"), nil)
	eq(t, get(z, "projection", "next30d", "hitsBudgetAt"), nil)
	o := Evaluate(EvalOptions{Config: map[string]any{"weeklyUsd": 30.0, "monthlyUsd": 100.0}, Windows: map[string]any{"d7": usd(70.0), "d30": usd(40.0)}, Now: at})
	eq(t, get(o, "projection", "next7d", "projectedUsd"), 70.0)
	eq(t, get(o, "projection", "next7d", "projectedOverBudget"), true)
	eq(t, get(o, "projection", "next30d", "projectedUsd"), 300.0)
	eq(t, get(o, "projection", "next30d", "projectedOverBudget"), true)
}

func TestProjectionDaysToBudget(t *testing.T) {
	at := local(2026, 6, 15, 12, 0)
	r := Evaluate(EvalOptions{Config: map[string]any{"dailyUsd": 10.0, "weeklyUsd": 50.0, "monthlyUsd": 100.0}, Windows: map[string]any{"today": usd(5.0), "d7": usd(70.0), "d30": usd(40.0)}, Now: at})
	eq(t, get(r, "projection", "next30d", "daysToBudget"), 6.0)
	eq(t, get(r, "projection", "next30d", "hitsBudgetAt"), at+6*calendar.DayMs)
	for _, d30 := range []float64{100, 130} {
		x := Evaluate(EvalOptions{Config: map[string]any{"monthlyUsd": 100.0}, Windows: map[string]any{"d7": usd(70.0), "d30": usd(d30)}, Now: at})
		eq(t, get(x, "projection", "next30d", "daysToBudget"), 0.0)
		eq(t, get(x, "projection", "next30d", "hitsBudgetAt"), at)
	}
	nb := Evaluate(EvalOptions{Config: map[string]any{"weeklyUsd": 50.0}, Windows: map[string]any{"d7": usd(70.0), "d30": usd(40.0)}, Now: at})
	eq(t, get(nb, "projection", "next30d", "daysToBudget"), nil)
	eq(t, get(nb, "projection", "next30d", "hitsBudgetAt"), nil)
	nd := Evaluate(EvalOptions{Config: map[string]any{"monthlyUsd": 100.0}, Windows: map[string]any{"d7": usd(70.0), "d30": usd(nil)}, Now: at})
	eq(t, get(nd, "projection", "next30d", "daysToBudget"), nil)
	eq(t, get(nd, "projection", "next30d", "hitsBudgetAt"), nil)
	np := Evaluate(EvalOptions{Config: map[string]any{"monthlyUsd": 100.0}, Windows: map[string]any{"d7": usd(nil), "d30": usd(40.0)}, Now: at})
	eq(t, get(np, "projection", "next30d", "paceUsd"), nil)
	eq(t, get(np, "projection", "next30d", "daysToBudget"), nil)
	eq(t, get(np, "projection", "next30d", "hitsBudgetAt"), nil)
}

func dayKey(t float64) string   { d, _, _ := periodKeys(t); return d }
func weekKey(t float64) string  { _, w, _ := periodKeys(t); return w }
func monthKey(t float64) string { _, _, m := periodKeys(t); return m }
