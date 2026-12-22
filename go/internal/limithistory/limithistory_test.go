package limithistory

import (
	"encoding/json"
	"math"
	"reflect"
	"sort"
	"strconv"
	"testing"
)

const T0 = 1_770_000_000_000.0
const MIN = 60_000.0

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func fp(v float64) *float64 { return &v }

func payload(usedPct float64, resetsAt any) map[string]any {
	return map[string]any{
		"generatedAt": T0,
		"providers": []any{map[string]any{"id": "claude", "label": "Claude", "plan": "pro",
			"windows": []any{map[string]any{"id": "five_hour", "label": "5h", "usedPct": usedPct, "resetsAt": resetsAt, "estimated": false}}}},
	}
}

func rt(v any) any {
	b, _ := json.Marshal(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func pairs(ps ...[2]float64) []any {
	out := make([]any, len(ps))
	for i, p := range ps {
		out[i] = []any{p[0], p[1]}
	}
	return out
}

func entryOf(h *History, key string) map[string]any {
	return h.ExportState()["keys"].(map[string]any)[key].(map[string]any)
}

func TestGapAndOrder(t *testing.T) {
	h := New(Options{MaxSamples: 10, MinGapMs: fp(5 * MIN)})
	reset := T0 + 3_600_000
	eq(t, h.Observe(payload(10, reset), T0), true)
	eq(t, h.Observe(payload(12, reset), T0+2*MIN), false)
	eq(t, h.Observe(payload(20, reset), T0+5*MIN), true)
	eq(t, h.Observe(payload(25, reset), T0+4*MIN), false)
	st := h.ExportState()
	eq(t, st["v"], 1.0)
	e := entryOf(h, "claude|five_hour")
	eq(t, e["p"], "Claude")
	eq(t, e["w"], "5h")
	eq(t, e["s"], pairs([2]float64{T0, 10}, [2]float64{T0 + 5*MIN, 20}))
	eq(t, h.Observe(payload(20, reset), T0+7*MIN), false)
	eq(t, h.Observe(payload(20, reset), T0+10*MIN), true)
	eq(t, len(entryOf(h, "claude|five_hour")["s"].([]any)), 3)
}

func TestResetRestarts(t *testing.T) {
	h := New(Options{MaxSamples: 10, MinGapMs: fp(5 * MIN)})
	h.Observe(payload(30, T0+1000), T0)
	h.Observe(payload(40, T0+1000), T0+10*MIN)
	reset2 := T0 + 7_200_000
	eq(t, h.Observe(payload(5, reset2), T0+20*MIN), true)
	e := entryOf(h, "claude|five_hour")
	eq(t, e["r"], reset2)
	eq(t, e["s"], pairs([2]float64{T0 + 20*MIN, 5}))
	n := New(Options{MaxSamples: 10, MinGapMs: fp(5 * MIN)})
	n.Observe(payload(1, nil), T0)
	n.Observe(payload(2, nil), T0+10*MIN)
	eq(t, len(entryOf(n, "claude|five_hour")["s"].([]any)), 2)
	n.Observe(payload(3, reset2), T0+20*MIN)
	eq(t, entryOf(n, "claude|five_hour")["s"], pairs([2]float64{T0 + 20*MIN, 3}))
}

func TestCapAndInvalid(t *testing.T) {
	h := New(Options{MaxSamples: 3, MinGapMs: fp(0)})
	reset := T0 + 3_600_000
	for n := 0; n < 5; n++ {
		h.Observe(payload(float64(n), reset), T0+float64(n)*MIN)
	}
	eq(t, entryOf(h, "claude|five_hour")["s"], pairs([2]float64{T0 + 2*MIN, 2}, [2]float64{T0 + 3*MIN, 3}, [2]float64{T0 + 4*MIN, 4}))
	for i, bad := range []any{nil, 42.0, map[string]any{}, map[string]any{"providers": "x"}, map[string]any{"providers": []any{nil, map[string]any{"id": "", "windows": []any{}},
		map[string]any{"id": "p", "windows": []any{nil, map[string]any{"id": "w", "usedPct": "x"}, map[string]any{"id": "w", "usedPct": -1.0}, map[string]any{"id": "w", "usedPct": math.Inf(1)}}}}}} {
		eq(t, h.Observe(bad, T0), false, i)
	}
	h.Observe(payload(10, reset), math.NaN())
}

func TestAttach(t *testing.T) {
	h := New(Options{MaxSamples: 10, MinGapMs: fp(5 * MIN)})
	reset := T0 + 3_600_000
	p := payload(10, reset)
	out := h.Attach(p).(map[string]any)
	if reflect.ValueOf(out).Pointer() == reflect.ValueOf(p).Pointer() {
		t.Fatal("not a clone")
	}
	if _, ok := out["providers"].([]any)[0].(map[string]any)["windows"].([]any)[0].(map[string]any)["samples"]; ok {
		t.Fatal("samples attached with nothing stored")
	}
	h.Observe(payload(10, reset), T0)
	h.Observe(payload(40, reset), T0+10*MIN)
	input := payload(50, reset)
	prov := input["providers"].([]any)[0].(map[string]any)
	prov["windows"] = append(prov["windows"].([]any), map[string]any{"id": "seven_day", "label": "7d", "usedPct": 1.0, "resetsAt": reset})
	att := h.Attach(input).(map[string]any)
	ap := att["providers"].([]any)[0].(map[string]any)
	aw := ap["windows"].([]any)
	eq(t, aw[0].(map[string]any)["samples"], pairs([2]float64{T0, 10}, [2]float64{T0 + 10*MIN, 40}))
	if _, ok := aw[1].(map[string]any)["samples"]; ok {
		t.Fatal("unseen window got samples")
	}
	if _, ok := prov["windows"].([]any)[0].(map[string]any)["samples"]; ok {
		t.Fatal("input mutated")
	}
	eq(t, ap["plan"], "pro")
	s := aw[0].(map[string]any)["samples"].([]any)
	s[0].([]any)[0] = 1.0
	eq(t, len(entryOf(h, "claude|five_hour")["s"].([]any)), 2)
	eq(t, entryOf(h, "claude|five_hour")["s"].([]any)[0].([]any)[0], T0)
	stale := h.Attach(payload(5, reset+60_000)).(map[string]any)
	if _, ok := stale["providers"].([]any)[0].(map[string]any)["windows"].([]any)[0].(map[string]any)["samples"]; ok {
		t.Fatal("stale samples")
	}
	eq(t, h.Attach(nil), nil)
	eq(t, h.Attach(map[string]any{"providers": "x"}).(map[string]any)["providers"], "x")
}

func TestStateRoundTrip(t *testing.T) {
	reset := T0 + 3_600_000
	h := New(Options{MaxSamples: 4, MinGapMs: fp(0)})
	h.Observe(payload(10, reset), T0)
	h.Observe(payload(20, reset), T0+MIN)
	exported := h.ExportState()
	b := New(Options{MaxSamples: 4, MinGapMs: fp(0), State: rt(exported)})
	eq(t, rt(b.ExportState()), rt(exported))
	eq(t, b.Observe(payload(30, reset), T0+2*MIN), true)
	eq(t, len(entryOf(b, "claude|five_hour")["s"].([]any)), 3)
	c := New(Options{MaxSamples: 4, MinGapMs: fp(0), State: exported})
	eq(t, rt(c.ExportState()), rt(exported))

	bad := New(Options{MaxSamples: 2, State: map[string]any{"v": 1.0, "keys": map[string]any{
		"a|b": map[string]any{"p": 3.0, "w": "x", "r": "nope", "s": []any{[]any{"x", 1.0}, []any{1.0, -1.0}, []any{100.0, 5.0}, []any{200.0, 6.0}, []any{300.0, 7.0}}},
		"":    map[string]any{"s": []any{[]any{1.0, 1.0}}},
		"c|d": map[string]any{"s": []any{}},
	}}})
	st := bad.ExportState()["keys"].(map[string]any)
	eq(t, len(st), 1)
	eq(t, st["a|b"], map[string]any{"p": nil, "w": "x", "r": nil, "s": pairs([2]float64{200, 6}, [2]float64{300, 7})})
	_ = New(Options{State: nil})
	if New(Options{State: "garbage"}).ExportState() != nil {
		t.Fatal("garbage state")
	}
	many := New(Options{MinGapMs: fp(0)})
	for n := 0; n < 70; n++ {
		many.Observe(map[string]any{"providers": []any{map[string]any{"id": "p" + strconv.Itoa(n), "label": "P",
			"windows": []any{map[string]any{"id": "w", "label": "W", "usedPct": float64(n), "resetsAt": T0 + 1000}}}}}, T0+float64(n)*MIN)
	}
	var keys []string
	for k := range many.ExportState()["keys"].(map[string]any) {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	eq(t, len(keys), 64)
	has := func(k string) bool { i := sort.SearchStrings(keys, k); return i < len(keys) && keys[i] == k }
	if !has("p69|w") || has("p0|w") || !has("p6|w") {
		t.Fatal(keys)
	}
	if New(Options{}).ExportState() != nil {
		t.Fatal("empty export")
	}
	// Numeric ids are stringified like JS String(n).
	num := New(Options{})
	num.Observe(map[string]any{"providers": []any{map[string]any{"id": 7.0, "windows": []any{map[string]any{"id": 1.5, "usedPct": 3.0}}}}}, T0)
	if _, ok := num.ExportState()["keys"].(map[string]any)["7|1.5"]; !ok {
		t.Fatal(num.ExportState())
	}
}
