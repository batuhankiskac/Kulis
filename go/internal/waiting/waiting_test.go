package waiting

import (
	"encoding/json"
	"math"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"kulis/internal/store"
)

const MIN = 60_000.0

var AT = float64(time.Date(2026, 3, 10, 12, 0, 0, 0, time.Local).UnixMilli())

func att(kind string, since float64) *store.Attention {
	return &store.Attention{Kind: kind, Since: since}
}

func sess(id string, a *store.Attention, mod func(s *store.Session)) *store.Session {
	s := &store.Session{ID: id, Harness: "claude", Project: "proj", Title: "title " + id, Model: "opus", Status: "running",
		LastActivityAt: AT - 10*MIN, Attention: a}
	if mod != nil {
		mod(s)
	}
	return s
}

func harness(h string) func(s *store.Session) { return func(s *store.Session) { s.Harness = h } }

func f(v float64) *float64 { return &v }

func norm(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func eqJSON(t *testing.T, got, want any, msg string) {
	t.Helper()
	if g, w := norm(t, got), norm(t, want); !reflect.DeepEqual(g, w) {
		t.Fatalf("%s:\n got  %v\n want %v", msg, g, w)
	}
}

func field(rows []any, k string) []any {
	out := []any{}
	for _, r := range rows {
		out = append(out, r.(map[string]any)[k])
	}
	return out
}

func totals(s map[string]any) map[string]any { return s["totals"].(map[string]any) }
func recent(s map[string]any) []any          { return s["recent"].([]any) }

func TestQueueFiltersAndSorts(t *testing.T) {
	tr := New(Options{Now: func() float64 { return AT }})
	in := []*store.Session{
		sess("b", &store.Attention{Kind: "input", Since: AT - 5*MIN, Tool: "bash"}, nil),
		sess("a", att("permission", AT-5*MIN), nil),
		sess("c", att("stalled", math.NaN()), func(s *store.Session) { s.LastActivityAt = AT - 20*MIN }),
		sess("d", att("tool-quiet", AT-50*MIN), nil),
		sess("e", nil, nil),
		sess("f", att("other", AT-50*MIN), nil),
		sess("g", att("input", math.NaN()), func(s *store.Session) { s.LastActivityAt = AT - 30*MIN }),
		nil,
		{ID: "42", Harness: "omp", Attention: att("input", AT-MIN)},
	}
	q := tr.Observe(in, AT)
	eqJSON(t, field(q, "id"), []any{"g", "c", "a", "b", "42"}, "order")
	g := q[0].(map[string]any)
	eqJSON(t, []any{g["kind"], g["since"], g["waitedMs"]}, []any{"input", AT - 30*MIN, 30 * MIN}, "fallback since")
	eqJSON(t, []any{q[2].(map[string]any)["waitedMs"], q[3].(map[string]any)["tool"], q[4].(map[string]any)["harness"]}, []any{5 * MIN, "bash", "omp"}, "fields")
	q2 := tr.Observe([]*store.Session{sess("x", att("input", AT+5*MIN), nil)}, AT)
	eqJSON(t, q2[0].(map[string]any)["waitedMs"], 0, "future clamp")
	raw := sess("long", &store.Attention{Kind: "input", Since: AT - MIN, Tool: strings.Repeat("t", 500)}, func(s *store.Session) {
		s.Title, s.Project, s.Model, s.Status = strings.Repeat("T", 500), strings.Repeat("P", 500), strings.Repeat("M", 500), strings.Repeat("S", 500)
	})
	r := tr.Observe([]*store.Session{raw}, AT)[0].(map[string]any)
	raw.Title = "mutated"
	if len(r["title"].(string)) != 160 || len(r["project"].(string)) != 160 || len(r["model"].(string)) != 160 ||
		len(r["tool"].(string)) != 160 || len(r["status"].(string)) != 40 {
		t.Fatal("caps")
	}
	keys := []string{}
	for k := range r {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	eqJSON(t, keys, []string{"harness", "id", "kind", "model", "project", "since", "status", "title", "tool", "waitedMs"}, "keys")
}

func TestMissingFields(t *testing.T) {
	tr := New(Options{Now: func() float64 { return AT }})
	eqJSON(t, tr.Observe(nil, AT), []any{}, "nil")
	eqJSON(t, tr.Observe([]*store.Session{{ID: "x", Attention: att("input", math.NaN()), LastActivityAt: math.NaN()}}, AT), []any{}, "no since")
	q := tr.Observe([]*store.Session{{ID: "x", Attention: att("input", AT-MIN)}}, AT)[0].(map[string]any)
	for _, k := range []string{"harness", "title", "project", "model", "tool", "status"} {
		if q[k] != nil {
			t.Fatal(k)
		}
	}
	tr.Snapshot([]*store.Session{{ID: "y", Attention: att("input", math.NaN()), LastActivityAt: math.NaN()}}, AT)
}

func TestEpisodesResolveOnce(t *testing.T) {
	now := AT
	tr := New(Options{Now: func() float64 { return now }})
	since := AT - 10*MIN
	tr.Observe([]*store.Session{sess("a", att("input", since), nil)}, AT)
	now = AT + 5*MIN
	perm := []*store.Session{sess("a", att("permission", now-MIN), nil)}
	tr.Observe(perm, now)
	snap := tr.Snapshot(perm, now)
	r0 := recent(snap)[0].(map[string]any)
	eqJSON(t, []any{totals(snap)["resolvedToday"], len(recent(snap)), r0["kind"], r0["resolvedAt"], r0["waitedMs"]},
		[]any{1, 1, "input", now, 15 * MIN}, "kind change")
	snap2 := tr.Snapshot(perm, now)
	eqJSON(t, []any{len(recent(snap2)), totals(snap2)["resolvedToday"]}, []any{1, 1}, "idempotent")
	now += 2 * MIN
	empty := tr.Snapshot(nil, now)
	r1 := recent(empty)[1].(map[string]any)
	eqJSON(t, []any{len(empty["queue"].([]any)), len(recent(empty)), r1["kind"], r1["waitedMs"]}, []any{0, 2, "permission", 3 * MIN}, "disappear")
	now += MIN
	if len(recent(tr.Snapshot(nil, now))) != 2 {
		t.Fatal("resolved again")
	}
}

func TestSinceChangeNewEpisode(t *testing.T) {
	tr := New(Options{})
	tr.Observe([]*store.Session{sess("a", att("stalled", AT-30*MIN), nil)}, AT)
	tr.Observe([]*store.Session{sess("a", att("stalled", AT-5*MIN), nil)}, AT)
	snap := tr.Snapshot([]*store.Session{sess("a", att("stalled", AT-5*MIN), nil)}, AT)
	eqJSON(t, []any{len(recent(snap)), recent(snap)[0].(map[string]any)["waitedMs"], totals(snap)["waiting"]}, []any{1, 30 * MIN, 1}, "since change")
}

func TestAggregation(t *testing.T) {
	now := AT
	tr := New(Options{Now: func() float64 { return now }, MaxRecent: f(2)})
	tr.Observe([]*store.Session{
		sess("a", att("input", AT-10*MIN), harness("claude")),
		sess("b", att("input", AT-4*MIN), harness("omp")),
	}, AT)
	now = AT + MIN
	tr.Observe(nil, now)
	tr.Observe([]*store.Session{
		sess("c", att("permission", now-3*MIN), harness("claude")),
		sess("d", att("stalled", now-8*MIN), harness("omp")),
		sess("e", att("input", now-2*MIN), harness("codex")),
	}, now)
	now += MIN
	d := sess("d", att("stalled", AT+MIN-8*MIN), harness("omp"))
	tr.Observe([]*store.Session{d}, now)
	snap := tr.Snapshot([]*store.Session{d}, now)
	eqJSON(t, snap["now"], now, "now")
	eqJSON(t, totals(snap), map[string]any{"waiting": 1, "longestMs": 9 * MIN, "resolvedToday": 4, "totalWaitedTodayMs": 23 * MIN,
		"medianWaitTodayMs": 4.5 * MIN, "longestWaitTodayMs": 11 * MIN}, "totals")
	eqJSON(t, len(snap["queue"].([]any)), 1, "queue")
	eqJSON(t, field(recent(snap), "id"), []any{"c", "e"}, "recent")
	eqJSON(t, snap["byHarness"], []any{
		map[string]any{"harness": "omp", "waiting": 1, "longestMs": 9 * MIN, "resolvedToday": 1, "totalWaitedTodayMs": 5 * MIN},
		map[string]any{"harness": "claude", "waiting": 0, "longestMs": 0, "resolvedToday": 2, "totalWaitedTodayMs": 15 * MIN},
		map[string]any{"harness": "codex", "waiting": 0, "longestMs": 0, "resolvedToday": 1, "totalWaitedTodayMs": 3 * MIN},
	}, "byHarness")
}

func TestResolvedCapAndDays(t *testing.T) {
	tr := New(Options{Now: func() float64 { return AT }, MaxResolved: f(3)})
	for _, x := range []struct {
		id string
		m  float64
	}{{"a", 10}, {"b", 5}, {"c", 4}, {"d", 3}} {
		tr.Observe([]*store.Session{sess(x.id, att("input", AT-x.m*MIN), nil)}, AT)
	}
	snap := tr.Snapshot(nil, AT+MIN)
	eqJSON(t, []any{field(recent(snap), "id"), totals(snap)["resolvedToday"]}, []any{[]any{"b", "c", "d"}, 3}, "cap")

	y := float64(time.Date(2026, 3, 9, 12, 0, 0, 0, time.Local).UnixMilli())
	t2 := New(Options{Now: func() float64 { return AT }})
	t2.Observe([]*store.Session{sess("old", att("input", y-MIN), nil)}, y)
	t2.Observe(nil, y)
	t2.Observe([]*store.Session{sess("new", att("input", AT-2*MIN), nil)}, AT)
	st := t2.Snapshot(nil, AT)
	if len(recent(st)) != 2 || dayKey(recent(st)[0].(map[string]any)["resolvedAt"].(float64)) != dayKey(y) {
		t.Fatal("yesterday kept")
	}
	eqJSON(t, totals(st), map[string]any{"waiting": 0, "longestMs": 0, "resolvedToday": 1, "totalWaitedTodayMs": 2 * MIN,
		"medianWaitTodayMs": 2 * MIN, "longestWaitTodayMs": 2 * MIN}, "today only")
	if bh := st["byHarness"].([]any); len(bh) != 1 || bh[0].(map[string]any)["resolvedToday"] != 1 {
		t.Fatal("byHarness")
	}
	next := t2.Snapshot(nil, AT+24*3600_000)
	eqJSON(t, []any{totals(next)["resolvedToday"], totals(next)["medianWaitTodayMs"], totals(next)["longestWaitTodayMs"],
		totals(next)["totalWaitedTodayMs"], len(next["byHarness"].([]any))}, []any{0, 0, 0, 0, 0}, "tomorrow")
}

func TestSnapshotDefaults(t *testing.T) {
	tr := New(Options{Now: func() float64 { return AT }})
	a := []*store.Session{sess("a", att("input", AT-2*MIN), nil)}
	snap := tr.Snapshot(a, math.NaN())
	eqJSON(t, []any{snap["now"], len(snap["queue"].([]any))}, []any{AT, 1}, "default now")
	snap2 := tr.Snapshot(a, math.NaN())
	eqJSON(t, []any{totals(snap2)["resolvedToday"], len(recent(snap2))}, []any{0, 0}, "nothing resolved")
	if len(tr.Observe(a, AT)) != 1 || len(tr.Snapshot(nil, AT)["queue"].([]any)) != 0 {
		t.Fatal("observe/snapshot")
	}
	if len(recent(tr.Snapshot(nil, AT))) != 1 || len(recent(tr.Snapshot(nil, AT))) != 1 {
		t.Fatal("idempotent")
	}
	z := New(Options{MaxResolved: f(0), MaxRecent: f(0)})
	z.Observe([]*store.Session{sess("a", att("input", AT-MIN), nil)}, AT)
	zs := z.Snapshot(nil, AT)
	eqJSON(t, []any{recent(zs), totals(zs)["resolvedToday"]}, []any{[]any{}, 0}, "zero caps")
}
