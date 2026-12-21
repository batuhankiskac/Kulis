package pricewatch

import (
	"encoding/json"
	"math"
	"reflect"
	"sort"
	"strings"
	"testing"
)

const T0 = 1_770_000_000_000.0

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func fp(v float64) *float64 { return &v }
func sp(s string) *string   { return &s }

func row(model string, in, out float64) Row {
	return Row{Model: model, Provider: "anthropic", InputPerM: in, OutputPerM: out, CacheReadPerM: fp(0.1)}
}

func rt(v any) any {
	b, _ := json.Marshal(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func keysOf(w *Watch) []string {
	var out []string
	for k := range w.ExportState()["models"].(map[string]any) {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func model(w *Watch, k string) map[string]any {
	return w.ExportState()["models"].(map[string]any)[k].(map[string]any)
}

func TestChanges(t *testing.T) {
	w := New(Options{})
	m2 := row("m2", 1, 2)
	m2.Provider = "nim"
	eq(t, w.Observe([]Row{row("m1", 3, 15), m2}, T0), Result{Changes: []Change{}, First: true})
	eq(t, keysOf(w), []string{"anthropic|m1", "nim|m2"})
	eq(t, model(w, "anthropic|m1"), map[string]any{"m": "m1", "p": "anthropic", "i": 3.0, "o": 15.0, "c": 0.1, "ts": T0})
	eq(t, w.Observe([]Row{row("m1", 3, 15)}, T0+1000), Result{Changes: []Change{}, First: false})
	eq(t, model(w, "anthropic|m1")["ts"], T0+1000)
	ch := w.Observe([]Row{row("m1", 4, 15)}, T0+2000)
	eq(t, ch.First, false)
	eq(t, ch.Changes, []Change{{Key: "anthropic|m1", Model: "m1", Provider: sp("anthropic"), From: Rate{3, 15}, To: Rate{4, 15}}})
	b, _ := json.Marshal(ch.Changes[0])
	eq(t, string(b), `{"key":"anthropic|m1","model":"m1","provider":"anthropic","from":{"inputPerM":3,"outputPerM":15},"to":{"inputPerM":4,"outputPerM":15}}`)
	r := row("m1", 4, 16)
	r.CacheReadPerM = fp(9)
	out := w.Observe([]Row{r}, T0+3000)
	eq(t, len(out.Changes), 1)
	eq(t, out.Changes[0].From, Rate{4, 15})
	eq(t, out.Changes[0].To, Rate{4, 16})
	r.CacheReadPerM = fp(0.2)
	eq(t, len(w.Observe([]Row{r}, T0+4000).Changes), 0)
	eq(t, len(w.Observe([]Row{row("m1", 4+1e-13, 16)}, T0+5000).Changes), 0)
}

func TestNoProvider(t *testing.T) {
	w := New(Options{})
	w.Observe([]Row{row("m1", 1, 2)}, T0)
	r := w.Observe([]Row{row("m1", 1, 2), {Model: "local", InputPerM: 0, OutputPerM: 0}}, T0+1000)
	eq(t, len(r.Changes), 0)
	eq(t, r.First, false)
	if _, ok := w.ExportState()["models"].(map[string]any)["|local"]; !ok {
		t.Fatal("no |local")
	}
	c := w.Observe([]Row{{Model: "local", InputPerM: 0.5}}, T0+2000)
	eq(t, len(c.Changes), 1)
	if c.Changes[0].Provider != nil {
		t.Fatal("provider")
	}
	eq(t, c.Changes[0].Key, "|local")
	b, _ := json.Marshal(c.Changes[0])
	if !strings.Contains(string(b), `"provider":null`) {
		t.Fatal(string(b))
	}
}

func TestRoundTrip(t *testing.T) {
	a := New(Options{})
	a.Observe([]Row{row("m1", 3, 15)}, T0)
	exported := rt(a.ExportState())
	b := New(Options{State: exported})
	eq(t, rt(b.ExportState()), exported)
	r := b.Observe([]Row{row("m1", 2, 10)}, T0+1000)
	eq(t, len(r.Changes), 1)
	eq(t, r.Changes[0].To, Rate{2, 10})
	c := New(Options{State: a.ExportState()})
	eq(t, rt(c.ExportState()), exported)
}

func TestInvalid(t *testing.T) {
	for _, bad := range []any{nil, 5.0, "x", map[string]any{}, map[string]any{"models": "x"}, map[string]any{"models": map[string]any{
		"k": nil, "j": map[string]any{"m": "", "i": 1.0, "o": 1.0}, "z": map[string]any{"m": "m", "i": -1.0, "o": 1.0}, "y": map[string]any{"m": "m", "i": 1.0, "o": math.NaN()}}}} {
		_ = New(Options{State: bad})
	}
	w2 := New(Options{State: map[string]any{"models": map[string]any{"p|m": map[string]any{"m": "m", "p": "p", "i": 1.0, "o": 2.0, "c": nil, "ts": 5.0}, "bad": map[string]any{"m": "x", "i": -1.0, "o": 1.0}}}})
	eq(t, keysOf(w2), []string{"p|m"})
	w := New(Options{})
	rows := []Row{{Model: "", InputPerM: 1, OutputPerM: 1}, {Model: "m", InputPerM: math.NaN(), OutputPerM: 1}, {Model: "m", InputPerM: 1, OutputPerM: -1}, {Model: "m", InputPerM: math.Inf(1), OutputPerM: 1}}
	eq(t, w.Observe(rows, T0), Result{Changes: []Change{}, First: true})
	if w.ExportState() != nil {
		t.Fatal("state")
	}
	w.Observe(nil, T0)
	w.Observe([]Row{row("m", 1, 1)}, math.NaN())
	long := New(Options{})
	long.Observe([]Row{{Model: strings.Repeat("m", 300), Provider: strings.Repeat("p", 200), InputPerM: 1, OutputPerM: 2}}, T0)
	for _, v := range long.ExportState()["models"].(map[string]any) {
		eq(t, len(v.(map[string]any)["m"].(string)), 120)
		eq(t, len(v.(map[string]any)["p"].(string)), 80)
	}
}

func TestMaxModels(t *testing.T) {
	w := New(Options{MaxModels: 3})
	for n, m := range []string{"a", "b", "c", "d", "e"} {
		w.Observe([]Row{row(m, 1, 1)}, T0+float64(n)*1000)
	}
	eq(t, keysOf(w), []string{"anthropic|c", "anthropic|d", "anthropic|e"})
	eq(t, len(w.Observe([]Row{row("c", 1, 1)}, T0+10_000).Changes), 0)
	eq(t, keysOf(w), []string{"anthropic|c", "anthropic|d", "anthropic|e"})
}
