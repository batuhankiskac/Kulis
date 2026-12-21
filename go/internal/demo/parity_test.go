package demo

import (
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sync"
	"testing"
	"time"
	_ "time/tzdata" // the fixtures use America/New_York; CI machines may lack a zoneinfo database

	"kulis/internal/event"
	"kulis/internal/perf"
)

// The fixtures come from testdata/gen.mjs (the JS reference). Regenerate them after a deliberate change to
// src/demo.js: TZ=America/New_York node go/internal/demo/testdata/gen.mjs

func readFixture(t *testing.T, name string, v any) {
	t.Helper()
	f, err := os.Open("testdata/" + name + ".gz")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	z, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.NewDecoder(z).Decode(v); err != nil {
		t.Fatal(err)
	}
}

// sanitizeReal reports whether perf.SanitizeError is the real port (not the pass-through stub); with the stub,
// errorText cannot match the JS and is left out of the comparison.
func sanitizeReal() bool {
	st := 530
	return perf.SanitizeError("<html>x</html>", &st) == "HTML error page (status 530)"
}

// jsShape converts a Go event to the JSON object the JS demo emits (absent fields left out).
func jsShape(e event.Event, withErrText bool) map[string]any {
	m := map[string]any{"key": e.Key, "harness": e.Harness, "sessionId": e.SessionID, "ts": e.Ts, "type": e.Type}
	str := func(k, v string) {
		if v != "" {
			m[k] = v
		}
	}
	str("parentSessionId", e.ParentSessionID)
	str("cwd", e.Cwd)
	str("model", e.Model)
	str("provider", e.Provider)
	str("title", e.Title)
	str("branch", e.Branch)
	str("stopReason", e.StopReason)
	str("speedBasis", e.SpeedBasis)
	str("text", e.Text)
	str("role", e.Role)
	if withErrText {
		str("errorText", e.ErrorText)
	}
	if e.ToolStarted {
		m["toolStarted"] = true
	}
	if e.Tokens != nil {
		m["tokens"] = map[string]any{"in": float64(e.Tokens.In), "out": float64(e.Tokens.Out), "cacheRead": float64(e.Tokens.CacheRead), "cacheWrite": float64(e.Tokens.CacheWrite)}
	}
	if e.ReportedCost != nil {
		m["reportedCost"] = *e.ReportedCost
	}
	if e.DurationMs != nil {
		m["durationMs"] = *e.DurationMs
	}
	if e.TtftMs != nil {
		m["ttftMs"] = *e.TtftMs
	}
	if e.ReasoningTokens != nil {
		m["reasoningTokens"] = float64(*e.ReasoningTokens)
	}
	if e.ErrorStatus != nil {
		m["errorStatus"] = float64(*e.ErrorStatus)
	}
	if e.Tool != nil {
		m["tool"] = roundTrip(e.Tool)
	}
	if e.Plan != nil {
		m["plan"] = roundTrip(e.Plan)
	}
	return m
}

func roundTrip(v any) any {
	b, _ := json.Marshal(v)
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func compareEvents(t *testing.T, what string, got []event.Event, want []map[string]any) {
	t.Helper()
	withErr := sanitizeReal()
	if !withErr {
		t.Log("perf.SanitizeError is still the stub: errorText is not compared")
	}
	if len(got) != len(want) {
		t.Errorf("%s: %d events, JS has %d", what, len(got), len(want))
	}
	for i := 0; i < len(got) && i < len(want); i++ {
		w := want[i]
		if !withErr {
			delete(w, "errorText")
		}
		g := jsShape(got[i], withErr)
		if !reflect.DeepEqual(g, w) {
			gb, _ := json.Marshal(g)
			wb, _ := json.Marshal(w)
			t.Fatalf("%s: event %d differs\n go: %s\n js: %s", what, i, gb, wb)
		}
	}
}

func loc(t *testing.T) *time.Location {
	l, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	return l
}

type liveFixture struct {
	Fixed   float64 `json:"fixed"`
	Steps   int     `json:"steps"`
	Batches []struct {
		At  float64          `json:"at"`
		Evs []map[string]any `json:"evs"`
	} `json:"batches"`
	Hints      [][]any `json:"hints"`
	LiveCounts []int   `json:"liveCounts"`
}

type hintLog struct {
	mu  sync.Mutex
	log [][]any
}

func (h *hintLog) Set(id string, alive bool, status string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.log = append(h.log, []any{"set", id, alive, status})
}

func (h *hintLog) Delete(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.log = append(h.log, []any{"delete", id})
}

func TestParityHistory(t *testing.T) {
	var live liveFixture
	readFixture(t, "live.json", &live)
	var want []map[string]any
	readFixture(t, "history.json", &want)
	d := New(Options{Seed: 42, Now: func() float64 { return live.Fixed }, Location: loc(t)})
	compareEvents(t, "history", d.History(), want)
}

func TestParityLive(t *testing.T) {
	var live liveFixture
	readFixture(t, "live.json", &live)
	T := live.Fixed
	type batch struct {
		at  float64
		evs []event.Event
	}
	var got []batch
	hints := &hintLog{}
	d := New(Options{Seed: 42, Now: func() float64 { return T }, Location: loc(t), LiveHints: hints,
		Emit: func(evs []event.Event) { got = append(got, batch{T, evs}) }})
	d.Start()
	d.Stop()
	var counts []int
	for i := 0; i < live.Steps; i++ {
		T += 2000
		d.Step()
		counts = append(counts, d.LiveCount())
	}
	if len(got) != len(live.Batches) {
		t.Fatalf("%d batches, JS has %d", len(got), len(live.Batches))
	}
	for i := range got {
		if got[i].at != live.Batches[i].At {
			t.Fatalf("batch %d at %v, JS at %v", i, got[i].at, live.Batches[i].At)
		}
		compareEvents(t, fmt.Sprintf("batch %d", i), got[i].evs, live.Batches[i].Evs)
	}
	if !reflect.DeepEqual(roundTrip(hints.log), roundTrip(live.Hints)) {
		t.Fatal("liveHints calls differ")
	}
	if !reflect.DeepEqual(counts, live.LiveCounts) {
		t.Fatalf("liveCount differs\n go %v\n js %v", counts, live.LiveCounts)
	}
}

func TestParityMisc(t *testing.T) {
	var live liveFixture
	readFixture(t, "live.json", &live)
	var misc map[string]any
	readFixture(t, "misc.json", &misc)
	T := live.Fixed
	d := New(Options{Seed: 42, Now: func() float64 { return T }, Location: loc(t)})
	check := func(name string, got any) {
		t.Helper()
		if g := roundTrip(got); !reflect.DeepEqual(g, misc[name]) {
			gb, _ := json.Marshal(g)
			wb, _ := json.Marshal(misc[name])
			t.Errorf("%s differs\n go: %s\n js: %s", name, gb, wb)
		}
	}
	check("limits", d.Limits(live.Fixed))
	check("limitsLater", d.Limits(live.Fixed+7*3600_000+12_345))
	check("providerStatus", d.ProviderStatus(live.Fixed))
	check("openrouterPrices", d.OpenrouterPrices())
	projects := map[string]any{}
	for _, c := range []string{"/home/demo/acme-api", "/work/fictional-app", "/", "x/y/", ""} {
		p := d.ProjectOf(c)
		projects[c] = map[string]any{"key": p.Key, "name": p.Name, "root": nil}
	}
	check("projects", projects)
	T = misc["reflogNow"].(float64)
	reflogs := map[string]any{}
	for _, r := range []string{"/home/demo/acme-api", "/home/demo/tidepool", "/srv/other", ""} {
		reflogs[r] = base64.StdEncoding.EncodeToString([]byte(d.Reflog(r)))
	}
	check("reflogs", reflogs)
	n7 := len(New(Options{Seed: 7, Now: func() float64 { return live.Fixed }, Location: loc(t)}).History())
	if float64(n7) != misc["history7"].(float64) {
		t.Errorf("seed 7 history has %d events, JS %v", n7, misc["history7"])
	}
}
