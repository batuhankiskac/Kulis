package store

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"testing"

	"kulis/internal/event"
)

const (
	T0  = 1_700_000_000_000.0
	S   = 1000.0
	MIN = 60 * S
)

type E = event.Event
type opt func(*E)

var keyN int

// ev builds an event with an auto key (like the JS test builders); opts override fields.
func ev(sid string, ts float64, typ string, opts ...opt) E {
	keyN++
	e := E{Key: fmt.Sprintf("k%d", keyN), Harness: "claude", SessionID: sid, Ts: ts, Type: typ}
	for _, o := range opts {
		o(&e)
	}
	return e
}

func h(x string) opt         { return func(e *E) { e.Harness = x } }
func cwd(x string) opt       { return func(e *E) { e.Cwd = x } }
func key(x string) opt       { return func(e *E) { e.Key = x } }
func nokey() opt             { return func(e *E) { e.Key = "" } }
func role(x string) opt      { return func(e *E) { e.Role = x } }
func text(x string) opt      { return func(e *E) { e.Text = x } }
func call(x string) opt      { return func(e *E) { e.CallID = x } }
func stop(x string) opt      { return func(e *E) { e.StopReason = x } }
func model(x string) opt     { return func(e *E) { e.Model = x } }
func provider(x string) opt  { return func(e *E) { e.Provider = x } }
func title(x string) opt     { return func(e *E) { e.Title = x } }
func started() opt           { return func(e *E) { e.ToolStarted = true } }
func heartbeat() opt         { return func(e *E) { e.Heartbeat = true } }
func cost(c float64) opt     { return func(e *E) { e.ReportedCost = &c } }
func copied(x string) opt    { return func(e *E) { e.CopiedFrom = x } }
func plan(p *event.Plan) opt { return func(e *E) { e.Plan = p } }
func parent(p string, inferred bool) opt {
	return func(e *E) { e.ParentSessionID = p; e.InferredParent = inferred }
}
func tool(name, summary string) opt {
	return func(e *E) { e.Tool = &event.Tool{Name: name, Summary: summary} }
}
func spawnOf(hn string) opt { return func(e *E) { e.Spawn = &event.Spawn{Harness: hn} } }
func toks(in, out, cr, cw int64) opt {
	return func(e *E) { e.Tokens = &event.Tokens{In: in, Out: out, CacheRead: cr, CacheWrite: cw} }
}
func errStatus(n int) opt  { return func(e *E) { e.ErrorStatus = &n } }
func errText(x string) opt { return func(e *E) { e.ErrorText = x } }

func mkAt(now float64, cfg Config) *Store {
	return New(Options{Now: func() float64 { return now }, Cfg: cfg})
}

func ap(s *Store, evs ...E) map[string]struct{} { return s.Apply(evs) }

func ids(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func alive(idList ...string) map[string]Hint {
	m := map[string]Hint{}
	for _, id := range idList {
		m[id] = Hint{PidAlive: bp(true), RegistryStatus: "busy"}
	}
	return m
}

func hintMap(id string, alive *bool, reg string) map[string]Hint {
	return map[string]Hint{id: {PidAlive: alive, RegistryStatus: reg}}
}

func js(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func eq[T comparable](t *testing.T, got, want T, msg ...any) {
	t.Helper()
	if got != want {
		t.Fatalf("got %v want %v %v", got, want, fmt.Sprint(msg...))
	}
}

func ok(t *testing.T, cond bool, msg ...any) {
	t.Helper()
	if !cond {
		t.Fatal(msg...)
	}
}

func finished(tr []Transition) []Transition {
	var out []Transition
	for _, x := range tr {
		if x.To == "finished" {
			out = append(out, x)
		}
	}
	return out
}

func attn(tr []Transition) []Transition {
	var out []Transition
	for _, x := range tr {
		if x.To == "attention" {
			out = append(out, x)
		}
	}
	return out
}

func attKind(s *Session) string {
	if s.Attention == nil {
		return ""
	}
	return s.Attention.Kind
}

var nan = math.NaN()
