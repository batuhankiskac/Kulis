package insights

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
)

var T0 = float64(time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC).UnixMilli())

const MIN = 60000.0

var NaN = math.NaN()

func tool(sid string, ts float64, sig string) *event.Event {
	return &event.Event{Key: fmt.Sprintf("%s:%v:%s", sid, ts, sig), Harness: "claude", SessionID: sid, Ts: ts, Type: "tool", Tool: &event.Tool{Name: "Bash", Sig: sig}}
}

// A session found to be hidden later leaves nothing behind; the others keep their state.
func TestForget(t *testing.T) {
	m := make1(nil)
	for _, sid := range []string{"a", "b", "c"} {
		m.ins.Observe(edit(sid, T0, "/w/p/x.js"), nil)
	}
	m.ins.Observe(edit("a", T0, "/w/p/only.js"), nil)
	if len(m.ins.Conflicts(T0)) != 3 {
		t.Fatalf("setup: %v", m.ins.Conflicts(T0))
	}
	m.ins.ForgetSession("a")
	c := m.ins.Conflicts(T0)
	if s := fmt.Sprint(c...); len(c) != 1 || strings.Contains(s, "a:a ") {
		t.Errorf("conflicts %v", c)
	}
	n := 0
	for _, f := range m.ins.ring {
		n += len(f)
	}
	if n != m.ins.frameCount || n == 0 {
		t.Errorf("frameCount %d, frames %d", m.ins.frameCount, n)
	}
	if _, ok := m.ins.paths.Get("/w/p/only.js"); ok {
		t.Error("path kept")
	}
}

func toolN(sid string, ts float64, sig, name string) *event.Event {
	e := tool(sid, ts, sig)
	e.Tool.Name = name
	return e
}
func edit(sid string, ts float64, file string) *event.Event {
	e := tool(sid, ts, fmt.Sprintf("e%v", ts))
	e.Tool.Name = "Edit"
	e.Tool.Files = []string{file}
	return e
}
func errEv(sid string, ts float64, sig string) *event.Event {
	return &event.Event{Harness: "claude", SessionID: sid, Ts: ts, Type: "tool_error", Sig: sig}
}
func usage(sid string, ts float64) *event.Event {
	return &event.Event{Harness: "claude", SessionID: sid, Ts: ts, Type: "usage"}
}

type alertRec struct{ k, ti, b string }

type rig struct {
	ins    *Insights
	alerts *[]alertRec
	t      *float64
}

func make1(shorten func(string) string) rig {
	alerts := &[]alertRec{}
	t := T0
	ins := New(Options{Now: func() float64 { return t }, Alert: func(k, ti, b string) bool {
		*alerts = append(*alerts, alertRec{k, ti, b})
		return true
	}, Shorten: shorten})
	return rig{ins, alerts, &t}
}

func last(p string) string { return p[strings.LastIndex(p, "/")+1:] }

func mustJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func TestConflictTwoSessions(t *testing.T) {
	r := make1(last)
	r.ins.Observe(edit("a", T0, "/w/p/x.js"), nil)
	r.ins.Observe(edit("b", T0+2*MIN, "/w/p/x.js"), nil)
	*r.t = T0 + 3*MIN
	c := r.ins.Conflicts(NaN)
	if len(c) != 1 {
		t.Fatal(c)
	}
	m := c[0].(map[string]any)
	if m["a"] != "a" || m["b"] != "b" || m["path"] != "x.js" {
		t.Fatal(m)
	}
	if len(*r.alerts) != 1 {
		t.Fatal(*r.alerts)
	}
	r.ins.Observe(edit("a", T0+3*MIN, "/w/p/x.js"), nil)
	if len(*r.alerts) != 1 {
		t.Fatal("re-alerted")
	}
	bs := r.ins.BySession("a", NaN)
	if len(bs) != 1 || bs[0].(map[string]any)["peer"] != "b" {
		t.Fatal(bs)
	}
	if len(r.ins.BySession("zzz", NaN)) != 0 {
		t.Fatal("zzz")
	}
	if p := r.ins.Peers("a", NaN); len(p) != 1 || p[0] != "b" {
		t.Fatal(p)
	}
}

func TestConflictSelfAndFar(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(edit("a", T0, "/f"), nil)
	r.ins.Observe(edit("a", T0+MIN, "/f"), nil)
	*r.t = T0 + ConflictWindowMs + 5*MIN
	r.ins.Observe(edit("b", *r.t, "/f"), nil)
	if n := len(r.ins.Conflicts(T0 + 20*MIN)); n != 0 {
		t.Fatal(n)
	}
}

func TestConflictExpires(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(edit("a", T0, "/f"), nil)
	r.ins.Observe(edit("b", T0+MIN, "/f"), nil)
	if len(r.ins.Conflicts(T0+5*MIN)) != 1 || len(r.ins.Conflicts(T0+20*MIN)) != 0 {
		t.Fatal("window")
	}
}

func TestConflictPerPathBounded(t *testing.T) {
	r := make1(nil)
	for i := 0; i < 40; i++ {
		r.ins.Observe(edit(fmt.Sprintf("s%d", i), T0+float64(i), "/same"), nil)
	}
	if r.ins.paths.Len() != 1 {
		t.Fatal(r.ins.paths.Len(), r.ins.frameCount)
	}
	if n := len(r.ins.EditsOf("/same")); n != perPath {
		t.Fatal(n)
	}
}

func TestStuckRepeat(t *testing.T) {
	r := make1(nil)
	for i := 0; i < 3; i++ {
		r.ins.Observe(tool("a", T0+float64(i)*1000, "same"), nil)
	}
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("early")
	}
	r.ins.Observe(tool("a", T0+3000, "same"), nil)
	s := r.ins.Stuck("a", NaN)
	if s == nil || s.Reason != "repeat" || s.Since != T0 {
		t.Fatal(s)
	}
	r.ins.Observe(tool("a", T0+4000, "same"), nil)
	if len(*r.alerts) != 1 {
		t.Fatal("one alert per episode", *r.alerts)
	}
	r.ins.Observe(tool("a", T0+5000, "other"), nil)
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("not cleared")
	}
}

func TestStuckError(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(tool("a", T0, "s1"), nil)
	r.ins.Observe(errEv("a", T0+1, "E"), nil)
	r.ins.Observe(errEv("a", T0+2, "E"), nil)
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("early")
	}
	r.ins.Observe(errEv("a", T0+3, "E"), nil)
	if s := r.ins.Stuck("a", NaN); s == nil || s.Reason != "error" {
		t.Fatal(s)
	}
	if len(*r.alerts) != 1 {
		t.Fatal(*r.alerts)
	}
	r.ins.Observe(edit("a", T0+4, "/f"), nil)
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("edit did not clear")
	}
}

func TestStuckBurn(t *testing.T) {
	r := make1(nil)
	sigs := []string{"r1", "r2", "r3"}
	ts := T0
	for i := 0; i < 24; i++ {
		ts = T0 + float64(i)*MIN
		*r.t = ts
		r.ins.Observe(usage("a", ts), nil)
		r.ins.Observe(tool("a", ts+1, sigs[i%3]), nil)
	}
	if s := r.ins.Stuck("a", NaN); s == nil || s.Reason != "burn" {
		t.Fatal(s)
	}
	r.ins.Observe(edit("a", ts+10, "/f"), nil)
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("edit did not clear burn")
	}
}

func TestDistinctReadsNotStuck(t *testing.T) {
	r := make1(nil)
	for i := 0; i < 60; i++ {
		ts := T0 + math.Floor(float64(i)*40*MIN/60)
		r.ins.Observe(usage("a", ts), nil)
		r.ins.Observe(toolN("a", ts+1, fmt.Sprintf("read%d", i), "Read"), nil)
		if r.ins.Stuck("a", NaN) != nil {
			t.Fatal("step", i)
		}
	}
}

func TestExitClears(t *testing.T) {
	r := make1(nil)
	for i := 0; i < 4; i++ {
		r.ins.Observe(tool("a", T0+float64(i), "same"), nil)
	}
	if r.ins.Stuck("a", NaN) == nil {
		t.Fatal("not stuck")
	}
	r.ins.Observe(&event.Event{Harness: "claude", SessionID: "a", Ts: T0 + 10, Type: "exit"}, nil)
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("exit did not clear")
	}
}

func TestObserveJunk(t *testing.T) {
	ins := New(Options{Now: func() float64 { return T0 }, Alert: func(k, ti, b string) bool { panic("x") }})
	for _, j := range []*event.Event{nil, {}, {SessionID: "a"}, {SessionID: "a", Ts: NaN, Type: "tool"}, {SessionID: "a", Ts: 1, Type: "tool"}} {
		ins.Observe(j, nil)
	}
	for i := 0; i < 4; i++ {
		ins.Observe(tool("a", T0+float64(i), "same"), nil)
	}
	ins2 := New(Options{Now: func() float64 { panic("clock") }, Shorten: func(string) string { panic("s") }})
	ins2.Observe(edit("a", 1, "/x"), nil)
	ins2.Observe(edit("b", 2, "/x"), nil)
	_ = ins2.Conflicts(NaN)
}

func TestReplayBasics(t *testing.T) {
	r := make1(last)
	ins := r.ins
	ins.Observe(&event.Event{Harness: "claude", SessionID: "p", Ts: T0, Type: "session"}, nil)
	ins.Observe(toolN("p", T0+1000, "a", "Read"), nil)
	ins.Observe(&event.Event{Harness: "omp", SessionID: "c", Ts: T0 + 20000, Type: "session", ParentSessionID: "p"}, nil)
	ins.Observe(edit("p", T0+30000, "/w/f.js"), nil)
	ins.Observe(edit("c", T0+31000, "/w/f.js"), nil)
	snaps := ins.Replay(T0, T0+40000, 10000)
	if len(snaps) != 5 {
		t.Fatal(len(snaps))
	}
	at := func(tt float64) map[string]any {
		for _, s := range snaps {
			if s.(map[string]any)["t"] == tt {
				return s.(map[string]any)
			}
		}
		return nil
	}
	ok := false
	for _, a := range at(T0 + 10000)["agents"].([]any) {
		m := a.(map[string]any)
		if m["sid"] == "p" && m["active"] == true && m["cat"] == "read" {
			ok = true
		}
	}
	if !ok {
		t.Fatal(mustJSON(at(T0 + 10000)))
	}
	if got := mustJSON(at(T0 + 20000)["edges"]); got != `[{"from":"p","kind":"spawn","to":"c"}]` {
		t.Fatal(got)
	}
	lastS := snaps[len(snaps)-1].(map[string]any)
	if got := mustJSON(lastS["conflicts"]); got != `[{"a":"c","b":"p","path":"f.js"}]` {
		t.Fatal(got)
	}
	lastS["agents"] = []any{}
	again := ins.Replay(T0, T0+40000, 10000)
	if len(again[len(again)-1].(map[string]any)["agents"].([]any)) == 0 {
		t.Fatal("mutation leaked")
	}
	if n := len(ins.Replay(T0, T0+20000, 1)); n != 5 {
		t.Fatal("step clamp", n)
	}
}

func TestReplaySpanAndCaps(t *testing.T) {
	r := make1(nil)
	H := 3600000.0
	r.ins.Observe(tool("a", T0, "x"), nil)
	r.ins.Observe(tool("a", T0+30*H, "y"), nil)
	r.ins.Observe(usage("a", T0+30*H+120000), nil)
	snaps := r.ins.Replay(T0-100*H, T0+30*H, H)
	if snaps[0].(map[string]any)["t"].(float64) < T0+6*H-1 || len(snaps) > 25 {
		t.Fatal(len(snaps))
	}
	big := make1(nil).ins
	for i := 0; i < 25000; i++ {
		big.Observe(tool(fmt.Sprintf("s%d", i%50), T0+float64(i)*5000+float64(i%50), fmt.Sprintf("g%d", i)), nil)
	}
	if f := big.frameCount; f > 20000 {
		t.Fatal(f)
	}
}

func TestReplayOrderIndependent(t *testing.T) {
	var evs []*event.Event
	for i := 0; i < 30; i++ {
		sid := "b"
		if i%2 == 1 {
			sid = "a"
		}
		name := "Read"
		if i%3 == 0 {
			name = "Bash"
		}
		evs = append(evs, toolN(sid, T0+float64(i)*4000, fmt.Sprintf("s%d", i), name))
	}
	evs = append(evs, &event.Event{Harness: "claude", SessionID: "b", Ts: T0 + 8000, Type: "session", ParentSessionID: "a"})
	norm := func(ins *Insights) string { return mustJSON(ins.Replay(T0, T0+130000, 10000)) }
	in1 := make1(nil).ins
	s1 := append([]*event.Event(nil), evs...)
	sort.SliceStable(s1, func(i, j int) bool { return s1[i].Ts < s1[j].Ts })
	for _, e := range s1 {
		in1.Observe(e, nil)
	}
	in2 := make1(nil).ins
	s2 := append([]*event.Event(nil), evs...)
	key := func(e *event.Event) int64 { return int64(e.Ts*7919) % 1013 }
	sort.SliceStable(s2, func(i, j int) bool { return key(s2[i]) < key(s2[j]) })
	for _, e := range s2 {
		in2.Observe(e, nil)
	}
	if norm(in1) != norm(in2) {
		t.Fatal("order dependent")
	}
}

func TestReplayCapWithoutNewMax(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(usage("newest", T0+3600000), nil)
	for s := 0; s < 40; s++ {
		for i := 0; i < 1000; i++ {
			r.ins.Observe(usage(fmt.Sprintf("s%d", s), T0+float64(i)*5000-3600000), nil)
		}
	}
	if f := r.ins.frameCount; f > 20000 {
		t.Fatal(f)
	}
}

func TestConflictOutOfOrder(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(edit("a", T0, "/x/f.js"), nil)
	r.ins.Observe(edit("a", T0+30*MIN, "/x/f.js"), nil)
	r.ins.Observe(edit("b", T0+2*MIN, "/x/f.js"), nil)
	*r.t = T0 + 3*MIN
	if len(r.ins.Conflicts(NaN)) != 1 {
		t.Fatal("missed")
	}
}

func TestStuckStale(t *testing.T) {
	r := make1(nil)
	for i := 0; i < 4; i++ {
		r.ins.Observe(tool("a", T0+float64(i), "same"), nil)
	}
	if r.ins.Stuck("a", NaN) == nil {
		t.Fatal("not stuck")
	}
	*r.t = T0 + 5*3600000
	if r.ins.Stuck("a", NaN) != nil {
		t.Fatal("stale still stuck")
	}
}

func TestConflictPathLRU(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(edit("a", T0, "/x/hot.js"), nil)
	for i := 0; i < 5001; i++ {
		r.ins.Observe(edit("a", T0+1000+float64(i), fmt.Sprintf("/x/o%d", i)), nil)
		if i%1000 == 0 {
			r.ins.Observe(edit("a", T0+1000+float64(i), "/x/hot.js"), nil)
		}
	}
	r.ins.Observe(edit("b", T0+6000, "/x/hot.js"), nil)
	*r.t = T0 + 7000
	found := false
	for _, c := range r.ins.Conflicts(NaN) {
		if c.(map[string]any)["path"] == "/x/hot.js" {
			found = true
		}
	}
	if !found {
		t.Fatal("hot path evicted")
	}
}

func TestConflictAlertKeyNoRawPath(t *testing.T) {
	r := make1(last)
	r.ins.Observe(edit("a", T0, "/opt/secret-client/src/x.js"), nil)
	r.ins.Observe(edit("b", T0+MIN, "/opt/secret-client/src/x.js"), nil)
	if len(*r.alerts) != 1 || strings.Contains((*r.alerts)[0].k, "secret-client") {
		t.Fatal(*r.alerts)
	}
	r.ins.Observe(edit("a", T0+2*MIN, "/opt/other/x.js"), nil)
	r.ins.Observe(edit("b", T0+3*MIN, "/opt/other/x.js"), nil)
	if len(*r.alerts) != 2 {
		t.Fatal(*r.alerts)
	}
	if (*r.alerts)[0].b != "a and b both edited x.js" {
		t.Fatal((*r.alerts)[0].b)
	}
}

func TestPathTagMatchesJS(t *testing.T) {
	// FNV-1a over UTF-16 code units, hex without padding (the expected values are fixed: clients see these tags).
	if got := pathTag("/w/x.js"); got != "6ad9ee05" || got != pathTagRef("/w/x.js") {
		t.Fatal(got)
	}
	if got := pathTag("/w/\u00e4\U0001F600.js"); got != "fc48c5ee" {
		t.Fatal(got)
	}
	if pathTag("") != "811c9dc5" {
		t.Fatal(pathTag(""))
	}
}

// pathTagRef is an independent re-statement of the loop with uint32 wrap-around.
func pathTagRef(p string) string {
	h := uint32(0x811c9dc5)
	for _, c := range p {
		h ^= uint32(c)
		h = h * 0x01000193
	}
	return fmt.Sprintf("%x", h)
}

func TestR12ReplayedNoAlerts(t *testing.T) {
	r := make1(nil)
	*r.t = T0 + 5*60*MIN
	for i := 0; i < 6; i++ {
		r.ins.Observe(tool("s", T0+float64(i)*1000, "same"), nil)
	}
	r.ins.Observe(edit("a", T0, "/w/x.js"), nil)
	r.ins.Observe(edit("b", T0+1000, "/w/x.js"), nil)
	if len(*r.alerts) != 0 {
		t.Fatal(*r.alerts)
	}
}

func TestR12FarFuture(t *testing.T) {
	r := make1(nil)
	r.ins.Observe(tool("s", T0, "a"), nil)
	r.ins.Observe(tool("s", T0+20*86400e3, "b"), nil)
	r.ins.Observe(tool("s", T0+1000, "c"), nil)
	if r.ins.frameCount < 2 {
		t.Fatal(r.ins.paths.Len(), r.ins.frameCount)
	}
}

func TestR12RepeatAndErrorSameTs(t *testing.T) {
	r := make1(nil)
	for i := 0; i < StuckSameSig; i++ {
		r.ins.Observe(tool("s", T0+float64(i)*1000, "x"), nil)
		r.ins.Observe(errEv("s", T0+float64(i)*1000, "E"), nil)
	}
	seen := map[string]bool{}
	rep := false
	for _, a := range *r.alerts {
		seen[a.k] = true
		if strings.Contains(a.b, "repeating") {
			rep = true
		}
	}
	if !(rep || len(*r.alerts) >= 1) || len(seen) != len(*r.alerts) {
		t.Fatal(*r.alerts)
	}
}

const NOW = 1_800_000_000_000.0

func TestFilesTally(t *testing.T) {
	ins := New(Options{Now: func() float64 { return NOW }})
	ed := func(sid, file string, ts float64) {
		ins.Observe(&event.Event{SessionID: sid, Ts: ts, Type: "tool", Harness: "claude", Tool: &event.Tool{Name: "Edit", Files: []string{file}}}, nil)
	}
	ed("a", "/srv/p/x.js", NOW-3000)
	ed("a", "/srv/p/x.js", NOW-3000)
	ed("a", "/srv/p/x.js", NOW-2000)
	ed("a", "/srv/p/y.js", NOW-1000)
	f := ins.Files("a")
	if len(f.Files) != 2 || f.Files[0].Path != "/srv/p/x.js" || f.Files[0].Edits != 2 || f.Files[1].Edits != 1 || f.Dropped != 0 {
		t.Fatal(f)
	}
	if g := ins.Files("nobody"); len(g.Files) != 0 || g.Dropped != 0 || mustJSON(g) != `{"files":[],"dropped":0}` {
		t.Fatal(g)
	}
	for i := 0; i < 130; i++ {
		ed("b", fmt.Sprintf("/srv/p/f%d.js", i), NOW-200000+float64(i))
	}
	g := ins.Files("b")
	if len(g.Files) != 100 || g.Dropped != 30 {
		t.Fatal(len(g.Files), g.Dropped)
	}
	for _, x := range g.Files {
		if x.Path == "/srv/p/f0.js" {
			t.Fatal("least recently edited not dropped")
		}
	}
}

func TestLastStuck(t *testing.T) {
	ins := New(Options{Now: func() float64 { return NOW }})
	for i := 0; i < 5; i++ {
		ins.Observe(&event.Event{SessionID: "a", Ts: NOW - 60000 + float64(i)*1000, Type: "tool", Harness: "claude", Tool: &event.Tool{Name: "Bash", Sig: "same"}}, nil)
	}
	ep := ins.LastStuck("a", NaN)
	if ep["reason"] != "repeat" || ep["tool"] != "Bash" || ep["active"] != true || ep["until"] != NOW-60000+4000 {
		t.Fatal(ep)
	}
	ins.Observe(&event.Event{SessionID: "a", Ts: NOW - 50000, Type: "tool", Harness: "claude", Tool: &event.Tool{Name: "Edit", Files: []string{"/srv/p/x.js"}}}, nil)
	if ins.Stuck("a", NaN) != nil {
		t.Fatal("still stuck")
	}
	ep = ins.LastStuck("a", NaN)
	if ep["active"] != false || ep["episodes"] != 1 {
		t.Fatal(ep)
	}
	if ins.LastStuck("nobody", NaN) != nil {
		t.Fatal("nobody")
	}
}

func TestEditsOf(t *testing.T) {
	ins := New(Options{Now: func() float64 { return 0 }})
	ins.Observe(edit("a", 1000, "/srv/vault/n.md"), nil)
	ins.Observe(edit("b", 3000, "/srv/vault/n.md"), nil)
	ins.Observe(edit("a", 2000, "/srv/vault/n.md"), nil)
	list := ins.EditsOf("/srv/vault/n.md")
	if mustJSON(list) != `[{"sid":"b","ts":3000},{"sid":"a","ts":2000},{"sid":"a","ts":1000}]` {
		t.Fatal(mustJSON(list))
	}
	list[0].Sid = "mutated"
	if ins.EditsOf("/srv/vault/n.md")[0].Sid != "b" {
		t.Fatal("not a copy")
	}
	if len(ins.EditsOf("/srv/vault/other.md")) != 0 || len(ins.EditsOf("")) != 0 {
		t.Fatal("unknown path")
	}
}

func TestS7DroppedNotDoubleCounted(t *testing.T) {
	ins := New(Options{Now: func() float64 { return 1e12 }})
	ts := 1e12
	ed := func(f string) {
		ins.Observe(&event.Event{SessionID: "s", Type: "tool", Ts: ts, Tool: &event.Tool{Name: "edit", Files: []string{f}}}, nil)
		ts++
	}
	for i := 0; i < 100; i++ {
		ed(fmt.Sprintf("/a/f%d", i))
	}
	ed("/a/f100")
	ed("/a/f0")
	r := ins.Files("s")
	if len(r.Files)+r.Dropped != 101 {
		t.Fatal(len(r.Files), r.Dropped)
	}
}

func TestR6ConflictStraddle(t *testing.T) {
	base := T0
	var alerts []string
	ins := New(Options{Now: func() float64 { return base + 22*MIN }, Alert: func(k, _, _ string) bool { alerts = append(alerts, k); return true }})
	ed := func(sid string, ts float64) {
		ins.Observe(&event.Event{Harness: "claude", SessionID: sid, Ts: ts, Type: "tool", Tool: &event.Tool{Name: "Edit", Sig: fmt.Sprintf("e%v", ts), Files: []string{"/x/f.js"}}}, nil)
	}
	uniq := func() int {
		m := map[string]bool{}
		for _, a := range alerts {
			m[a] = true
		}
		return len(m)
	}
	ed("A", base+9*MIN)
	ed("B", base+9.5*MIN)
	ed("A", base+10.5*MIN)
	ed("B", base+11*MIN)
	if uniq() != 1 {
		t.Fatal(alerts)
	}
	ed("A", base+21*MIN)
	ed("B", base+21.5*MIN)
	if uniq() != 2 {
		t.Fatal(alerts)
	}
}

func TestR13LoopFoundRunning(t *testing.T) {
	tt := NOW
	var alerts []string
	ins := New(Options{Now: func() float64 { return tt }, Alert: func(k, _, _ string) bool { alerts = append(alerts, k); return true }})
	bash := func(sid string, ts float64, sig string) *event.Event {
		return &event.Event{SessionID: sid, Harness: "claude", Ts: ts, Type: "tool", Tool: &event.Tool{Name: "Bash", Sig: sig}}
	}
	for m := 40; m >= 0; m -= 2 {
		ins.Observe(bash("s1", NOW-float64(m)*60000, "Bash:npm test"), nil)
	}
	for k := 1; k <= 5; k++ {
		tt = NOW + float64(k)*60000
		ins.Observe(bash("s1", tt, "Bash:npm test"), nil)
	}
	ok := false
	for _, k := range alerts {
		if strings.HasPrefix(k, "stuck:s1:") {
			ok = true
		}
	}
	if !ok {
		t.Fatal(alerts)
	}
	alerts = nil
	tt = NOW
	ins.Observe(&event.Event{SessionID: "s2", Harness: "claude", Ts: NOW, Type: "message", Role: "assistant"}, nil)
	for m := 0; m < 6; m++ {
		ins.Observe(bash("s2", NOW-5*3600e3+float64(m)*1000, "Bash:ls"), nil)
	}
	if len(alerts) != 0 {
		t.Fatal(alerts)
	}
}

func TestR13FarFutureKeepsRing(t *testing.T) {
	ins := New(Options{Now: func() float64 { return NOW }})
	for h := 23; h >= 0; h-- {
		ins.Observe(&event.Event{SessionID: fmt.Sprintf("s%d", h), Harness: "claude", Ts: NOW - float64(h)*3600e3, Type: "message", Role: "user"}, nil)
	}
	before := mustJSON(ins.Replay(NOW-24*3600e3, NOW, 3600e3))
	ins.Observe(&event.Event{SessionID: "bad", Harness: "x", Ts: NOW + 20*86400e3, Type: "message", Role: "user"}, nil)
	if !strings.Contains(mustJSON(ins.Replay(NOW-24*3600e3, NOW, 3600e3)), `"s23"`) || !strings.Contains(before, `"s23"`) {
		t.Fatal("ring shortened")
	}
}

func TestR22WithheldThenReady(t *testing.T) {
	tt := NOW
	ready := false
	var sent []string
	ins := New(Options{Now: func() float64 { return tt }, Alert: func(k, _, _ string) bool {
		if !ready {
			return false
		}
		sent = append(sent, k)
		return true
	}})
	bash := func(ts float64) {
		ins.Observe(&event.Event{SessionID: "s1", Harness: "claude", Ts: ts, Type: "tool", Tool: &event.Tool{Name: "Bash", Sig: "Bash:npm test"}}, nil)
	}
	for m := 8; m >= 1; m-- {
		bash(NOW - float64(m)*60000)
	}
	if len(sent) != 0 {
		t.Fatal(sent)
	}
	ready = true
	tt = NOW + 60000
	bash(tt)
	count := func() int {
		n := 0
		for _, k := range sent {
			if strings.HasPrefix(k, "stuck:s1:") {
				n++
			}
		}
		return n
	}
	if count() != 1 {
		t.Fatal(sent)
	}
	tt += 60000
	bash(tt)
	if count() != 1 {
		t.Fatal("once only", sent)
	}
	if !regexp.MustCompile(`^stuck:s1:repeat:\d+$`).MatchString(sent[0]) {
		t.Fatal(sent[0])
	}
}

func TestMetaHarnessAndParent(t *testing.T) {
	ins := New(Options{Now: func() float64 { return T0 }})
	ins.Observe(&event.Event{SessionID: "c", Ts: T0, Type: "message", Role: "user"}, &Meta{Harness: "omp", ParentID: "p"})
	snaps := ins.Replay(T0-5000, T0, 5000)
	got := mustJSON(snaps[len(snaps)-1])
	if !strings.Contains(got, `"kind":"handoff"`) || !strings.Contains(got, `"harness":"omp"`) {
		t.Fatal(got)
	}
}

func TestToolCategory(t *testing.T) {
	for in, want := range map[string]string{"Edit": "edit", "apply_patch": "edit", "mcp_create": "edit", "Bash": "shell", "Read": "read",
		"WebFetch": "web", "web_search": "web", "Task": "agent", "Thing": "other", "": "other"} {
		if got := ToolCategory(in); got != want {
			t.Errorf("%q: %s want %s", in, got, want)
		}
	}
}

// A clock-skewed event counts at most as far ahead as in the store.
func TestSkewCapIsTheStores(t *testing.T) {
	ins := New(Options{Now: func() float64 { return T0 }})
	ins.Observe(tool("s", T0+3*3600e3, "a"), nil)
	if st, _ := ins.sess.Get("s"); st.lastTs != T0+event.MaxSkewMs {
		t.Fatal(st.lastTs - T0)
	}
}

// A conflict on a hidden path is not reported anywhere, and is there once the path is no longer hidden.
func TestHiddenPathsAreNotReported(t *testing.T) {
	hidden := true
	var alerts []string
	ins := New(Options{Now: func() float64 { return T0 }, Hidden: func(p string) bool { return hidden && p == "/v/secret.md" },
		Alert: func(_, _, body string) bool { alerts = append(alerts, body); return true }})
	edit := func(sid string, ts float64) {
		ins.Observe(&event.Event{Harness: "claude", SessionID: sid, Ts: ts, Type: "tool", Tool: &event.Tool{Name: "Edit", Files: []string{"/v/secret.md"}}}, nil)
	}
	reported := func() []int {
		replay := 0
		for _, f := range ins.Replay(T0-MIN, T0, 5000) {
			replay += len(f.(map[string]any)["conflicts"].([]any))
		}
		return []int{len(ins.Conflicts(NaN)), len(ins.RawConflicts(NaN)), len(ins.BySession("a", NaN)), min(replay, 1), len(alerts)}
	}
	edit("a", T0-3000)
	edit("b", T0-2000)
	if got := reported(); !slices.Equal(got, []int{0, 0, 0, 0, 0}) {
		t.Errorf("hidden, but reported: %v", got)
	}
	hidden = false
	edit("a", T0-1000) // the alert was withheld, not used up
	if got := reported(); !slices.Equal(got, []int{1, 1, 1, 1, 1}) {
		t.Errorf("no longer hidden: %v", got)
	}
}
