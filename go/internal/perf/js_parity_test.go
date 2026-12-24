package perf

import (
	"math"
	"reflect"
	"testing"
)

// Ports of the callSpeed / classifyError / cache / context / histogram cases of the removed Node perf test.

func fp(v float64) *float64 { return &v }

func meas(out, in int64, dur, ttft float64) SpeedInput {
	return SpeedInput{Out: out, In: in, DurationMs: fp(dur), TtftMs: fp(ttft), SpeedBasis: "measured"}
}

func TestCallSpeedMeasuredAndEstimated(t *testing.T) {
	s := CallSpeed(meas(500, 2000, 6000, 1000))
	if s == nil || s.Tps != 100 || *s.TtftMs != 1000 || *s.PrefillTps != 2000 || s.Basis != "measured" {
		t.Fatalf("measured: %+v", s)
	}
	// A first token under 50 ms carries no prefill speed.
	s = CallSpeed(meas(500, 2000, 5040, 40))
	if s == nil || s.PrefillTps != nil || *s.TtftMs != 40 || s.Basis != "measured" {
		t.Fatalf("fast first token: %+v", s)
	}
	// Estimated: no ttft, no prefill.
	s = CallSpeed(SpeedInput{Out: 300, DurationMs: fp(3000), SpeedBasis: "estimated"})
	if s == nil || s.Tps != 100 || s.TtftMs != nil || s.PrefillTps != nil || s.Basis != "estimated" {
		t.Fatalf("estimated: %+v", s)
	}
}

func TestCallSpeedRefusesEveryInvalidShape(t *testing.T) {
	st := 530
	bad := map[string]SpeedInput{
		"no output":          meas(0, 10, 6000, 1000),
		"negative output":    meas(-5, 10, 6000, 1000),
		"stop error":         func() SpeedInput { r := meas(500, 2000, 6000, 1000); r.StopReason = "error"; return r }(),
		"error status":       func() SpeedInput { r := meas(500, 2000, 6000, 1000); r.ErrorStatus = &st; return r }(),
		"zero duration":      meas(500, 2000, 0, 1000),
		"negative duration":  meas(500, 2000, -3, 1000),
		"no duration":        {Out: 500, In: 2000, TtftMs: fp(1000), SpeedBasis: "measured"},
		"duration == ttft":   meas(500, 2000, 1000, 1000),
		"duration < ttft":    meas(500, 2000, 500, 1000),
		"tps above 2000":     meas(100000, 0, 1000, 10),
		"tps below 0.1":      meas(1, 0, 60000, 10),
		"ttft above 10 min":  meas(500, 2000, 900000, 600001),
		"no basis":           {Out: 500, In: 2000, DurationMs: fp(6000), TtftMs: fp(1000)},
		"unknown basis":      {Out: 500, DurationMs: fp(6000), TtftMs: fp(1000), SpeedBasis: "guess"},
		"measured, no ttft":  {Out: 500, DurationMs: fp(6000), SpeedBasis: "measured"},
		"measured, NaN ttft": {Out: 500, DurationMs: fp(6000), TtftMs: fp(math.NaN()), SpeedBasis: "measured"},
		"NaN duration":       {Out: 500, DurationMs: fp(math.NaN()), SpeedBasis: "estimated"},
		"Inf duration":       {Out: 500, DurationMs: fp(math.Inf(1)), SpeedBasis: "estimated"},
		"estimated too fast": {Out: 100000, DurationMs: fp(1000), SpeedBasis: "estimated"},
	}
	for name, r := range bad {
		if s := CallSpeed(r); s != nil {
			t.Errorf("%s: got %+v, want nil", name, s)
		}
	}
	if s := CallSpeed(SpeedInput{}); s != nil {
		t.Errorf("zero value: %+v", s)
	}
}

func TestCallSpeedMeasuredIsOutOverTimeAfterFirstToken(t *testing.T) {
	for _, c := range [][3]float64{{100, 2000, 500}, {900, 10000, 2000}, {50, 1000, 100}} {
		s := CallSpeed(meas(int64(c[0]), 0, c[1], c[2]))
		if s == nil {
			t.Fatalf("%v: nil", c)
		}
		want := c[0] / ((c[1] - c[2]) / 1000)
		if math.Abs(s.Tps-want) > 1e-9 || s.Tps <= 0 || s.Tps > 2000 || s.Basis != "measured" {
			t.Errorf("%v: %+v, want tps %v", c, s, want)
		}
	}
}

func TestClassifyErrorStatusMapping(t *testing.T) {
	kind := func(code int) *ErrClass { return ClassifyError("error", &code, "") }
	if c := kind(429); c.Kind != "rate_limit" || *c.Status != 429 {
		t.Errorf("429: %+v", c)
	}
	if c := kind(530); c.Kind != "tunnel" || *c.Status != 530 {
		t.Errorf("530: %+v", c)
	}
	for _, s := range []int{520, 523, 529} {
		if k := kind(s).Kind; k != "tunnel" {
			t.Errorf("%d: %s", s, k)
		}
	}
	for _, s := range []int{500, 502, 503, 504} {
		if k := kind(s).Kind; k != "server" {
			t.Errorf("%d: %s", s, k)
		}
	}
	for _, s := range []int{401, 403} {
		if k := kind(s).Kind; k != "auth" {
			t.Errorf("%d: %s", s, k)
		}
	}
	for _, s := range []int{400, 404, 422} {
		if k := kind(s).Kind; k != "client" {
			t.Errorf("%d: %s", s, k)
		}
	}
	if *kind(503).Status != 503 {
		t.Error("status not carried")
	}
}

func TestClassifyErrorTextFallbackAndNonErrors(t *testing.T) {
	if c := ClassifyError("error", nil, "Request timed out after 60s (timeout)"); c == nil || c.Kind != "timeout" {
		t.Errorf("timeout: %+v", c)
	}
	if c := ClassifyError("error", nil, "overloaded_error: Overloaded"); c == nil || c.Kind != "overloaded" {
		t.Errorf("overloaded: %+v", c)
	}
	if c := ClassifyError("error", nil, ""); c == nil || c.Kind != "other" || c.Status != nil {
		t.Errorf("other: %+v", c)
	}
	for _, sr := range []string{"aborted", "stop", "toolUse", "end_turn", ""} {
		if c := ClassifyError(sr, nil, ""); c != nil {
			t.Errorf("%q is not an error: %+v", sr, c)
		}
	}
}

// Where the two classifiers there used to be disagreed, the more telling class won.
func TestClassifyErrorPrefersTheTellingClass(t *testing.T) {
	for _, c := range []struct {
		status int // 0 = none
		text   string
		want   string
	}{
		{408, "", "timeout"},
		{529, `{"type":"overloaded_error"}`, "overloaded"},
		{529, "", "tunnel"},
		{524, "a timeout occurred", "tunnel"},
		{503, "Overloaded", "server"},
		{400, "quota exceeded", "rate_limit"},
		{400, "invalid api key", "auth"},
		{400, "context deadline exceeded", "timeout"},
		{400, "bad field", "client"},
		{0, "Too many requests", "rate_limit"},
		{0, "read ECONNRESET", "network"},
		{0, "503 Service Unavailable", "server"},
		{0, "context deadline exceeded", "timeout"},
		{0, "something odd", "other"},
		{200, "something odd", "other"},
	} {
		var st *int
		if c.status != 0 {
			st = &c.status
		}
		if got := ClassifyError("error", st, c.text); got.Kind != c.want {
			t.Errorf("%d %q: %s, want %s", c.status, c.text, got.Kind, c.want)
		}
	}
}

func TestCacheRatio(t *testing.T) {
	eq := func(got *float64, want float64) bool { return got != nil && math.Abs(*got-want) < 1e-12 }
	if !eq(CacheRatio(100, 300, 100), 0.6) {
		t.Error("0.6")
	}
	if CacheRatio(0, 0, 0) != nil {
		t.Error("no prompt tokens must be nil")
	}
	if !eq(CacheRatio(50, 0, 0), 0) || !eq(CacheRatio(0, 10, 0), 1) {
		t.Error("edges")
	}
	// Garbage counts are ignored rather than poisoning the ratio.
	if !eq(CacheRatio(math.NaN(), 10, -4), 1) {
		t.Error("NaN/negative counts")
	}
}

func TestCacheSavingsUsd(t *testing.T) {
	rates := &Rates{InputPerM: fp(3), CacheReadPerM: fp(0.3)}
	if v := CacheSavingsUsd(2_000_000, rates); v == nil || math.Abs(*v-5.4) > 1e-9 {
		t.Fatalf("savings = %v", v)
	}
	for name, r := range map[string]*Rates{
		"nil rates":         nil,
		"no input price":    {CacheReadPerM: fp(0.3)},
		"no cache price":    {InputPerM: fp(3)},
		"NaN input price":   {InputPerM: fp(math.NaN()), CacheReadPerM: fp(1)},
		"Inf cache price":   {InputPerM: fp(3), CacheReadPerM: fp(math.Inf(1))},
		"empty rate struct": {},
	} {
		if v := CacheSavingsUsd(2_000_000, r); v != nil {
			t.Errorf("%s: %v", name, *v)
		}
	}
	if v := CacheSavingsUsd(0, rates); v == nil || *v != 0 {
		t.Errorf("no cache reads: %v", v)
	}
}

func TestContextFill(t *testing.T) {
	if WarnPct != 80 || CritPct != 95 {
		t.Fatal("thresholds")
	}
	for _, w := range []*float64{nil, fp(0), fp(-1)} {
		got := ContextFill(5000, w)
		want := map[string]any{"tokens": 5000.0, "window": nil, "pct": nil, "level": "unknown"}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("window %v: %v", w, got)
		}
	}
	got := ContextFill(35000, fp(100000))
	if !reflect.DeepEqual(got, map[string]any{"tokens": 35000.0, "window": 100000.0, "pct": 35.0, "level": "ok"}) {
		t.Errorf("35%%: %v", got)
	}
	for tokens, level := range map[float64]string{79999: "ok", 80000: "warn", 94999: "warn", 95000: "crit", 150000: "crit"} {
		if l := ContextFill(tokens, fp(100000))["level"]; l != level {
			t.Errorf("%v tokens: %v, want %s", tokens, l, level)
		}
	}
	if p := ContextFill(1, fp(3))["pct"]; p != 33.3 {
		t.Errorf("1/3: %v", p)
	}
	if p := ContextFill(2, fp(3))["pct"]; p != 66.7 {
		t.Errorf("2/3: %v", p)
	}
	if p := ContextFill(0, fp(1000))["pct"]; p != 0.0 {
		t.Errorf("0 tokens: %v", p)
	}
}

// lcg is the generator of the JS test, so the sample sets are the same.
func lcg(seed int64) func() float64 {
	s := seed
	return func() float64 {
		s = (s*1103515245 + 12345) & 0x7fffffff
		return float64(s) / 0x7fffffff
	}
}

// histAdd adds v's bin.
func histAdd(h Hist, kind string, v float64, sign int64) int {
	return HistAddBin(h, BinOf(kind, v), sign)
}

func TestHistAddThenRemoveRestoresThePriorState(t *testing.T) {
	for _, kind := range []string{"tps", "ttft"} {
		h := Hist{}
		if len(h) != 0 {
			t.Fatal("new histogram is not empty")
		}
		histAdd(h, kind, 50, 1)
		histAdd(h, kind, 70, 1)
		before := HistMerge(h, nil)
		rnd := lcg(3)
		vals := make([]float64, 50)
		for i := range vals {
			vals[i] = 1 + rnd()*900
			histAdd(h, kind, vals[i], 1)
		}
		for _, v := range vals {
			histAdd(h, kind, v, -1)
		}
		if !reflect.DeepEqual(h, before) {
			t.Fatalf("%s: %v, want %v", kind, h, before)
		}
		histAdd(h, kind, 50, -1)
		histAdd(h, kind, 70, -1)
		if len(h) != 0 {
			t.Fatalf("%s: empty bins were kept: %v", kind, h)
		}
	}
}

func TestHistAddReturnsTheBinAndHistAddBinReversesIt(t *testing.T) {
	h := Hist{}
	b := histAdd(h, "tps", 42, 1)
	if b != BinOf("tps", 42) || h[b] != 1 {
		t.Fatalf("bin %d, hist %v", b, h)
	}
	HistAddBin(h, b, 1)
	if h[b] != 2 {
		t.Fatalf("%v", h)
	}
	HistAddBin(h, b, -1)
	HistAddBin(h, b, -1)
	if len(h) != 0 {
		t.Fatalf("%v", h)
	}
}

func TestHistQuantileIsWithinOneBinOfTheSampleQuantile(t *testing.T) {
	for _, c := range []struct {
		kind   string
		lo, hi float64
	}{{"tps", 0.5, 1500}, {"ttft", 20, 120000}} {
		rnd := lcg(11)
		vals := make([]float64, 1000)
		h := Hist{}
		for i := range vals {
			vals[i] = c.lo * math.Pow(c.hi/c.lo, rnd())
			histAdd(h, c.kind, vals[i], 1)
		}
		sorted := append([]float64(nil), vals...)
		for i := 1; i < len(sorted); i++ { // insertion sort: no import, 1000 values
			for j := i; j > 0 && sorted[j-1] > sorted[j]; j-- {
				sorted[j-1], sorted[j] = sorted[j], sorted[j-1]
			}
		}
		for _, p := range []float64{0.5, 0.9} {
			truth := sorted[int(math.Min(float64(len(sorted)-1), math.Floor(p*float64(len(sorted)))))]
			q := HistQuantile(h, c.kind, p)
			if q == nil {
				t.Fatalf("%s p%v: nil", c.kind, p)
			}
			if d := BinOf(c.kind, *q) - BinOf(c.kind, truth); d < -1 || d > 1 {
				t.Errorf("%s p%v: q=%v truth=%v (bins %d vs %d)", c.kind, p, *q, truth, BinOf(c.kind, *q), BinOf(c.kind, truth))
			}
		}
	}
}

func TestHistQuantileEmptyAndSingle(t *testing.T) {
	if HistQuantile(Hist{}, "tps", 0.5) != nil || HistQuantile(Hist{}, "ttft", 0.9) != nil {
		t.Error("empty histogram must give nil")
	}
	h := Hist{}
	histAdd(h, "tps", 100, 1)
	q := HistQuantile(h, "tps", 0.5)
	if q == nil {
		t.Fatal("nil")
	}
	if d := BinOf("tps", *q) - BinOf("tps", 100); d < -1 || d > 1 {
		t.Errorf("single sample: %v", *q)
	}
}

func TestHistMergeIsAdditiveAndDoesNotMutate(t *testing.T) {
	a, b := Hist{}, Hist{}
	rnd := lcg(5)
	all := Hist{}
	for i := 0; i < 80; i++ {
		v := 1 + rnd()*300
		histAdd(a, "tps", v, 1)
		histAdd(all, "tps", v, 1)
	}
	for i := 0; i < 60; i++ {
		v := 1 + rnd()*300
		histAdd(b, "tps", v, 1)
		histAdd(all, "tps", v, 1)
	}
	aCopy, bCopy := HistMerge(a, nil), HistMerge(b, nil)
	m := HistMerge(a, b)
	if !reflect.DeepEqual(a, aCopy) || !reflect.DeepEqual(b, bCopy) {
		t.Fatal("HistMerge changed an input")
	}
	if !reflect.DeepEqual(m, all) {
		t.Fatalf("merge != histogram of all samples")
	}
	if !reflect.DeepEqual(HistMerge(a, Hist{}), a) || len(HistMerge(Hist{}, Hist{})) != 0 {
		t.Fatal("merging with an empty histogram")
	}
}

func TestHistFromJSONValidates(t *testing.T) {
	h := Hist{}
	for _, v := range []float64{3, 30, 300, 1200} {
		histAdd(h, "tps", v, 1)
	}
	obj := map[string]any{}
	for b, c := range h {
		obj[itoa(b)] = float64(c)
	}
	back, ok := HistFromJSON(obj)
	if !ok || !reflect.DeepEqual(back, h) {
		t.Fatalf("round trip: %v %v", back, ok)
	}
	if _, ok := HistFromJSON(map[string]any{}); !ok {
		t.Error("{} must be valid")
	}
	for name, v := range map[string]any{
		"nil": nil, "string": "x", "non-numeric key": map[string]any{"a": 1.0}, "negative count": map[string]any{"3": -1.0},
		"string count": map[string]any{"3": "x"}, "zero count": map[string]any{"3": 0.0}, "fractional count": map[string]any{"3": 1.5},
		"negative bin": map[string]any{"-1": 1.0}, "bin out of range": map[string]any{"9999": 1.0},
	} {
		if _, ok := HistFromJSON(v); ok {
			t.Errorf("%s accepted", name)
		}
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	s := ""
	for ; n > 0; n /= 10 {
		s = string(rune('0'+n%10)) + s
	}
	return s
}

func TestBinsAreFixedAndMonotone(t *testing.T) {
	if TpsBins <= 0 || TtftBins <= 0 {
		t.Fatal("bin counts")
	}
	for _, kind := range []string{"tps", "ttft"} {
		if BinOf(kind, 77) != BinOf(kind, 77) {
			t.Error("not deterministic")
		}
		if !(BinOf(kind, 10) <= BinOf(kind, 100) && BinOf(kind, 100) <= BinOf(kind, 1000)) {
			t.Errorf("%s not monotone", kind)
		}
		for _, v := range []float64{math.NaN(), -5, 0, math.Inf(1), 1e12} {
			if b := BinOf(kind, v); b < 0 || b >= TpsBins {
				t.Errorf("%s %v: bin %d out of range", kind, v, b)
			}
		}
	}
}
