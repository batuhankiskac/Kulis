package planning

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"kulis/internal/jsx"
)

const (
	tMin = 60_000.0
	tH   = 3_600_000.0
)

var tNow = float64(time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC).UnixMilli())
var nan = math.NaN()

func W(used float64) Window   { return Window{UsedPct: used, ResetsAt: tNow + 2*tH} }
func S(t, pct float64) Sample { return Sample{Ts: t, UsedPct: pct, ResetsAt: tNow + 2*tH} }
func opts(s []Sample) PlanOptions {
	return PlanOptions{Samples: s, UsdPerPct: nan, MedianSessionUsd: nan, Now: tNow}
}

func TestPlanWindowKeys(t *testing.T) {
	r := PlanWindow(W(30), opts(nil))
	m := r.Map()
	if len(m) != 6 {
		t.Fatalf("keys %v", m)
	}
	if *r.RemainingPct != 70 || *r.ResetsAt != tNow+2*tH || r.ProjectedFullAt != nil || r.RemainingUsd != nil || r.TypicalSessions != nil {
		t.Fatalf("%+v", r)
	}
}

func TestProjection(t *testing.T) {
	t0 := tNow - tH
	ok := PlanWindow(W(30), opts([]Sample{S(t0, 20), S(tNow, 30)}))
	if ok.ProjectedFullAt == nil || math.Abs(*ok.ProjectedFullAt-(tNow+7*tH)) > 2*tMin {
		t.Fatal("projectedFullAt")
	}
	if *ok.ExhaustsBeforeReset != false {
		t.Fatal("exhausts")
	}
	hot := PlanWindow(W(50), opts([]Sample{S(t0, 20), S(tNow, 50)}))
	if !(*hot.ProjectedFullAt < tNow+2*tH) || !*hot.ExhaustsBeforeReset {
		t.Fatal("hot")
	}
	if PlanWindow(W(30), opts([]Sample{S(tNow, 30)})).ProjectedFullAt != nil || PlanWindow(W(30), opts(nil)).ProjectedFullAt != nil {
		t.Fatal("too few samples")
	}
	old := Sample{Ts: t0, UsedPct: 20, ResetsAt: tNow - 3*tH}
	if PlanWindow(W(30), opts([]Sample{old, S(tNow, 30)})).ProjectedFullAt != nil {
		t.Fatal("old instance counted")
	}
	if PlanWindow(W(30), opts([]Sample{old, S(t0, 20), S(tNow, 30)})).ProjectedFullAt == nil {
		t.Fatal("current instance")
	}
	if PlanWindow(W(30), opts([]Sample{S(t0, 30), S(tNow, 30)})).ProjectedFullAt != nil ||
		PlanWindow(W(30), opts([]Sample{S(t0, 40), S(tNow, 30)})).ProjectedFullAt != nil {
		t.Fatal("flat/falling")
	}
}

func TestUnknowns(t *testing.T) {
	noPace := PlanWindow(W(30), opts(nil))
	if noPace.ExhaustsBeforeReset != nil && *noPace.ExhaustsBeforeReset {
		t.Fatal()
	}
	nr := PlanWindow(Window{UsedPct: 30, ResetsAt: nan}, opts([]Sample{{Ts: tNow - tH, UsedPct: 20, ResetsAt: nan}, {Ts: tNow, UsedPct: 30, ResetsAt: nan}}))
	if nr.ResetsAt != nil || nr.ExhaustsBeforeReset != nil {
		t.Fatal("no reset")
	}
}

func TestUsd(t *testing.T) {
	o := opts(nil)
	o.MedianSessionUsd = 5
	if r := PlanWindow(W(40), o); r.RemainingUsd != nil || r.TypicalSessions != nil {
		t.Fatal()
	}
	o.UsdPerPct, o.MedianSessionUsd = 0.5, 4
	r := PlanWindow(W(40), o)
	if *r.RemainingPct != 60 || *r.RemainingUsd != 30 || *r.TypicalSessions != 7 {
		t.Fatalf("%+v", r)
	}
	for _, m := range []float64{nan, 0, -3} {
		o.MedianSessionUsd = m
		if PlanWindow(W(40), o).TypicalSessions != nil {
			t.Fatal(m)
		}
	}
	// 0.3 / 0.1 must give 3 sessions
	o.UsdPerPct, o.MedianSessionUsd = 0.01, 0.1
	if r := PlanWindow(W(70), o); *r.RemainingUsd != 0.3 || *r.TypicalSessions != 3 {
		t.Fatalf("%+v", r)
	}
}

func TestClamp(t *testing.T) {
	o := opts(nil)
	o.UsdPerPct, o.MedianSessionUsd = 1, 2
	unk := PlanWindow(W(nan), o)
	if unk.RemainingPct != nil || unk.RemainingUsd != nil || unk.TypicalSessions != nil {
		t.Fatal()
	}
	if *PlanWindow(W(100), o).RemainingPct != 0 {
		t.Fatal()
	}
	PlanWindow(W(10), opts([]Sample{{Ts: nan, UsedPct: 1}, {UsedPct: nan}}))
}

func TestMedian(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cases := []struct {
		in   []*float64
		want *float64
	}{
		{nil, nil},
		{[]*float64{nil, f(nan), f(math.Inf(1))}, nil},
		{[]*float64{nil, f(nan), f(5), f(math.Inf(1))}, f(5)},
		{[]*float64{f(3), f(1), f(2)}, f(2)},
		{[]*float64{f(1), nil, f(3), f(2), f(nan)}, f(2)},
		{[]*float64{f(4), f(1), f(3), f(2)}, f(2.5)},
		{[]*float64{f(0), f(0), f(10)}, f(0)},
	}
	for i, c := range cases {
		got := MedianSessionUsd(c.in)
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Fatalf("case %d", i)
		}
	}
}

func TestJSNumber(t *testing.T) {
	for in, want := range map[float64]string{0: "0", 1: "1", -2.5: "-2.5", 1768910400000: "1768910400000", 1e21: "1e+21", 1e-7: "1e-7", 0.000001: "0.000001", 123.456: "123.456", 1.5e300: "1.5e+300"} {
		if got := jsx.NumString(in); got != want {
			t.Errorf("%v: %q want %q", in, got, want)
		}
	}
	if jsx.Round(-2.5) != -2 || jsx.Round(2.5) != 3 || jsx.Round(0.49999999999999994) != 0 {
		t.Fatal("JSRound")
	}
}

// ---- limit alerts --------------------------------------------------------------------------------------------

var r1t = tNow + 2*tH
var r2t = r1t + 5*tH

type po struct {
	reset     float64
	estimated bool
	provider  string
	id        string
}

func payload(used any, o po) map[string]any {
	if o.reset == 0 {
		o.reset = r1t
	}
	if o.provider == "" {
		o.provider = "claude"
	}
	if o.id == "" {
		o.id = "five_hour"
	}
	return map[string]any{"providers": []any{map[string]any{"id": o.provider, "windows": []any{map[string]any{
		"id": o.id, "label": o.id, "usedPct": used, "resetsAt": o.reset, "estimated": o.estimated, "windowMs": 5 * tH}}}}}
}

type call struct{ key, title, body string }

func setup(state any) (*LimitAlerts, *[]call) {
	calls := &[]call{}
	a := NewLimitAlerts(AlertsOptions{Alert: func(k, ti, b string) bool { *calls = append(*calls, call{k, ti, b}); return true }, Now: func() float64 { return tNow }, State: state})
	return a, calls
}

func TestAlertsOnce(t *testing.T) {
	a, c := setup(nil)
	a.Observe(payload(50.0, po{}))
	a.Observe(payload(79.0, po{}))
	if len(*c) != 0 {
		t.Fatal()
	}
	a.Observe(payload(81.0, po{}))
	a.Observe(payload(82.0, po{}))
	a.Observe(payload(81.0, po{}))
	if len(*c) != 1 {
		t.Fatal(len(*c))
	}
	a.Observe(payload(96.0, po{}))
	a.Observe(payload(97.0, po{}))
	a.Observe(payload(100.0, po{}))
	if len(*c) != 2 || (*c)[0].key == (*c)[1].key {
		t.Fatal(*c)
	}
	want := "claude five_hour is 81% used; resets 2026-01-20 14:00 UTC."
	if (*c)[0].body != want || (*c)[0].title != "claude five_hour at 80%" || (*c)[0].key != "limit:claude|five_hour|1768917600000:80" {
		t.Fatalf("%+v", (*c)[0])
	}
}

func TestAlertsJumpAndInstances(t *testing.T) {
	a, c := setup(nil)
	a.Observe(payload(97.0, po{}))
	a.Observe(payload(98.0, po{}))
	if len(*c) != 1 || !strings.Contains((*c)[0].title, "95%") {
		t.Fatal(*c)
	}
	b, c2 := setup(nil)
	b.Observe(payload(85.0, po{}))
	b.Observe(payload(85.0, po{provider: "codex", id: "primary"}))
	b.Observe(payload(85.0, po{id: "seven_day"}))
	if len(*c2) != 3 {
		t.Fatal()
	}
}

func TestAlertsReset(t *testing.T) {
	a, c := setup(nil)
	a.Observe(payload(85.0, po{}))
	a.Observe(payload(3.0, po{reset: r2t}))
	if len(*c) != 2 || !strings.Contains(strings.ToLower((*c)[1].title+(*c)[1].body), "reset") {
		t.Fatal(*c)
	}
	a.Observe(payload(4.0, po{reset: r2t}))
	if len(*c) != 2 {
		t.Fatal()
	}
	q, qc := setup(nil)
	q.Observe(payload(40.0, po{}))
	q.Observe(payload(2.0, po{reset: r2t}))
	if len(*qc) != 0 {
		t.Fatal()
	}
	m, mc := setup(nil)
	m.Observe(payload(90.0, po{}))
	m.Observe(payload(20.0, po{}))
	n := len(*mc)
	m.Observe(payload(1.0, po{reset: r2t}))
	if len(*mc) != n+1 || (*mc)[n].body != "The claude five_hour window reset after reaching 90%. Full capacity is available again." {
		t.Fatal(*mc)
	}
}

func TestAlertsEstimated(t *testing.T) {
	a, c := setup(nil)
	a.Observe(payload(nil, po{estimated: true}))
	a.Observe(payload(nan, po{estimated: true}))
	if len(*c) != 0 {
		t.Fatal()
	}
	a.Observe(payload(85.0, po{estimated: true}))
	if len(*c) != 1 || !strings.Contains((*c)[0].title, "estimated") || !strings.Contains((*c)[0].body, "about 85% used (estimated)") {
		t.Fatal(*c)
	}
}

func TestAlertsRestore(t *testing.T) {
	a, c := setup(nil)
	a.Observe(payload(97.0, po{}))
	if len(*c) < 1 {
		t.Fatal()
	}
	b, _ := json.Marshal(a.ExportState())
	var st any
	_ = json.Unmarshal(b, &st)
	again, ac := setup(st)
	again.Observe(payload(97.0, po{}))
	again.Observe(payload(85.0, po{}))
	if len(*ac) != 0 {
		t.Fatal(*ac)
	}
	again.Observe(payload(2.0, po{reset: r2t}))
	if len(*ac) != 1 {
		t.Fatal(*ac)
	}
	// the typed State restores the same way
	typed, tc := setup(a.ExportState())
	typed.Observe(payload(97.0, po{}))
	if len(*tc) != 0 {
		t.Fatal()
	}
}

func TestAlertsPrune(t *testing.T) {
	run := func(n int) int {
		a, _ := setup(nil)
		for i := 0; i < n; i++ {
			a.Observe(payload(85.0, po{reset: r1t + float64(i)*5*tH}))
		}
		b, _ := json.Marshal(a.ExportState())
		return len(b)
	}
	s60, s300, s10 := run(60), run(300), run(10)
	if float64(s300) > float64(s60)*1.1 || s60 <= s10 {
		t.Fatal(s10, s60, s300)
	}
}

func TestAlertsJunk(t *testing.T) {
	a, c := setup(nil)
	for _, bad := range []any{nil, map[string]any{}, map[string]any{"providers": nil}, map[string]any{"providers": []any{nil, map[string]any{}, map[string]any{"windows": []any{nil, map[string]any{}}}}}, "x"} {
		a.Observe(bad)
	}
	if len(*c) != 0 {
		t.Fatal()
	}
	p := NewLimitAlerts(AlertsOptions{Alert: func(string, string, string) bool { panic("boom") }, Now: func() float64 { return tNow }})
	p.Observe(payload(99.0, po{}))
}

func TestAlertsJitter(t *testing.T) {
	a, c := setup(nil)
	a.Observe(payload(85.0, po{reset: r1t - 600}))
	a.Observe(payload(85.0, po{reset: r1t - 400}))
	a.Observe(payload(86.0, po{reset: r1t + 100}))
	if len(*c) != 1 || !strings.Contains((*c)[0].title, "80%") {
		t.Fatal(*c)
	}
}

func TestAlertsStable(t *testing.T) {
	tt := tNow
	a := NewLimitAlerts(AlertsOptions{Now: func() float64 { return tt }})
	a.Observe(payload(85.0, po{}))
	s1, _ := json.Marshal(a.ExportState())
	tt += 60_000
	a.Observe(payload(85.0, po{}))
	s2, _ := json.Marshal(a.ExportState())
	if string(s1) != string(s2) {
		t.Fatal()
	}
}

// A notice the notifier withholds (it is not ready yet) is raised again, until it goes out once.
func TestAlertsWithheldAreRetried(t *testing.T) {
	ready, tt := false, tNow
	var got []string
	a := NewLimitAlerts(AlertsOptions{Now: func() float64 { return tt }, Alert: func(k, _, _ string) bool {
		if ready {
			got = append(got, k)
		}
		return ready
	}})
	a.Observe(payload(85.0, po{}))
	if n := len(a.ExportState().Instances[0].Fired); n != 0 {
		t.Fatal("a withheld level counts as fired", n)
	}
	ready = true
	a.Observe(payload(85.0, po{}))
	a.Observe(payload(85.0, po{}))
	if len(got) != 1 {
		t.Fatal(got)
	}
	ready, tt = false, r1t+1000
	a.Observe(payload(1.0, po{reset: r2t}))
	ready = true
	a.Observe(payload(1.0, po{reset: r2t}))
	a.Observe(payload(1.0, po{reset: r2t}))
	if len(got) != 2 || !strings.HasPrefix(got[1], "limit-reset:") {
		t.Fatal(got)
	}
	// Not hours later.
	ready, tt = false, r2t+1000
	a.Observe(payload(90.0, po{reset: r2t}))
	a.Observe(payload(1.0, po{reset: r2t + 5*tH}))
	ready, tt = true, r2t+staleResetMs+1000
	a.Observe(payload(1.0, po{reset: r2t + 5*tH}))
	if len(got) != 2 {
		t.Fatal(got)
	}
}
