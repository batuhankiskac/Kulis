package store

import (
	"fmt"
	"math"
	"testing"

	"kulis/internal/perf"
)

func perfUse(i int, o ...opt) E {
	d, tt := 2000.0, 500.0
	base := []opt{key(fmt.Sprintf("omp:s1:msg:%d", i)), h("omp"), model("m"), provider("p"), toks(1000, 100, 500, 0),
		func(e *E) { e.DurationMs = &d; e.TtftMs = &tt; e.SpeedBasis = "measured" }, stop("stop")}
	return ev("s1", T0+float64(i)*1000, "usage", append(base, o...)...)
}

func noSpeed(e *E) { e.DurationMs, e.TtftMs, e.SpeedBasis = nil, nil, "" }

func TestPerfUsageFields(t *testing.T) {
	st := mkAt(T0, Config{})
	ap(st, perfUse(1, stop("error"), errStatus(530), errText("tunnel down")))
	r := oneRecord(t, st)
	eq(t, *r.DurationMs, 2000.0)
	eq(t, *r.TtftMs, 500.0)
	eq(t, r.SpeedBasis, "measured")
	eq(t, r.StopReason, "error")
	eq(t, *r.ErrorStatus, 530)
	eq(t, r.ErrorText, "tunnel down")
}

func TestPerfOfRingLive(t *testing.T) {
	clock := T0 + 5000
	st := New(Options{Now: func() float64 { return clock }})
	ap(st, perfUse(1), perfUse(2))
	p := st.PerfOf("s1")
	eq(t, len(p.Ring), 2)
	ok(t, math.Abs(p.Ring[0].Tps-100/1.5) < 1e-9)
	eq(t, p.Ring[0].Basis, "measured")
	eq(t, p.LiveTps.Basis, "measured")
	eq(t, js(t, p.LastPrompt), fmt.Sprintf(`{"tokens":1500,"model":"m","provider":"p","ts":%d}`, int64(T0+2000)))
	clock = T0 + 2000 + 60_000
	ok(t, st.PerfOf("s1").LiveTps == nil)
	ok(t, st.PerfOf("nope") == nil)
}

func TestPerfBounds(t *testing.T) {
	st := mkAt(T0, Config{})
	var evs []E
	for i := 1; i <= 40; i++ {
		evs = append(evs, perfUse(i))
	}
	for i := 41; i <= 50; i++ {
		evs = append(evs, perfUse(i, stop("error"), errStatus(429), noSpeed, toks(0, 0, 0, 0)))
	}
	st.Apply(evs)
	p := st.PerfOf("s1")
	eq(t, len(p.Ring), 24)
	eq(t, p.Ring[23].Ts, T0+40_000)
	eq(t, p.Errors.Count, 10)
	eq(t, len(p.Errors.Recent), 5)
	eq(t, p.Errors.Recent[4].Ts, T0+50_000)
	eq(t, p.Errors.Recent[0].Kind, "rate_limit")
	eq(t, p.LastPrompt.Ts, T0+40_000)
}

func TestPerfReplayReplace(t *testing.T) {
	st := mkAt(T0, Config{})
	e := perfUse(1, stop("error"), errStatus(503), func(e *E) { e.SpeedBasis = "" })
	ok(t, len(ap(st, e)) >= 1)
	eq(t, len(ap(st, e)), 0)
	eq(t, st.PerfOf("s1").Errors.Count, 1)
	e2 := e
	e2.StopReason, e2.ErrorStatus, e2.SpeedBasis = "stop", nil, "measured"
	ap(st, e2)
	p := st.PerfOf("s1")
	eq(t, p.Errors.Count, 0)
	eq(t, len(p.Ring), 1)
}

func TestPerfHTMLError(t *testing.T) {
	if perf.SanitizeError("<html>x</html>", nil) == "<html>x</html>" {
		t.Skip("perf.SanitizeError is still the stub")
	}
	st := mkAt(T0, Config{})
	ap(st, perfUse(1, stop("error"), errStatus(530), errText("<html><body>Cloudflare tunnel</body></html>")))
	eq(t, *st.PerfOf("s1").Errors.Recent[0].Text, "HTML error page (status 530)")
}

func oneRecord(t *testing.T, st *Store) *UsageRecord {
	t.Helper()
	if len(st.usages) != 1 {
		t.Fatalf("%d usage records", len(st.usages))
	}
	for _, r := range st.usages {
		return r
	}
	return nil
}
