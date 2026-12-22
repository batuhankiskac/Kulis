package stats

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"
	"testing"

	"kulis/internal/event"
)

// The cross-check replays testdata/crosscheck-ops.json (recorded from the original JS implementation; frozen) and
// compares every view with testdata/crosscheck-expected.json (numbers within 1e-9 relative).

type jsUsage struct {
	Key       *string  `json:"key"`
	Ts        *float64 `json:"ts"`
	Harness   string   `json:"harness"`
	Provider  string   `json:"provider"`
	Model     string   `json:"model"`
	Project   string   `json:"project"`
	SessionID *string  `json:"sessionId"`
	Tokens    struct {
		In, Out, CacheRead, CacheWrite float64
	} `json:"tokens"`
	ApiEquivalentUsd *float64 `json:"apiEquivalentUsd"`
	BilledUsd        *float64 `json:"billedUsd"`
	CacheSavedUsd    *float64 `json:"cacheSavedUsd"`
	DurationMs       *float64 `json:"durationMs"`
	TtftMs           *float64 `json:"ttftMs"`
	SpeedBasis       string   `json:"speedBasis"`
	StopReason       string   `json:"stopReason"`
	ErrorStatus      *int     `json:"errorStatus"`
	ErrorText        string   `json:"errorText"`
	ProjectKey       string   `json:"projectKey"`
	ProjectName      string   `json:"projectName"`
	Branch           string   `json:"branch"`
}

type jsSession struct {
	ID             string   `json:"id"`
	Harness        string   `json:"harness"`
	ParentID       *string  `json:"parentId"`
	StartedAt      *float64 `json:"startedAt"`
	LastActivityAt *float64 `json:"lastActivityAt"`
	Project        *string  `json:"project"`
}

type jsOp struct {
	Op string     `json:"op"`
	U  *jsUsage   `json:"u"`
	S  *jsSession `json:"s"`
	ID string     `json:"id"`
}

func nanOr(p *float64) float64 {
	if p == nil {
		return math.NaN()
	}
	return *p
}

func strOr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (u *jsUsage) usage() Usage {
	return Usage{
		Key: strOr(u.Key), Ts: nanOr(u.Ts), Harness: u.Harness, Provider: u.Provider, Model: u.Model, Project: u.Project,
		SessionID:        strOr(u.SessionID),
		Tokens:           event.Tokens{In: int64(u.Tokens.In), Out: int64(u.Tokens.Out), CacheRead: int64(u.Tokens.CacheRead), CacheWrite: int64(u.Tokens.CacheWrite)},
		ApiEquivalentUsd: u.ApiEquivalentUsd, BilledUsd: u.BilledUsd, CacheSavedUsd: u.CacheSavedUsd, DurationMs: u.DurationMs, TtftMs: u.TtftMs,
		SpeedBasis: u.SpeedBasis, StopReason: u.StopReason, ErrorStatus: u.ErrorStatus, ErrorText: u.ErrorText,
		ProjectKey: u.ProjectKey, ProjectName: u.ProjectName, Branch: u.Branch,
	}
}

func applyOps(s *Stats, ops []jsOp) {
	for _, o := range ops {
		switch o.Op {
		case "add":
			s.AddUsage(o.U.usage())
		case "session":
			x := o.S
			s.UpsertSession(SessionInfo{ID: x.ID, Harness: x.Harness, ParentID: strOr(x.ParentID), StartedAt: nanOr(x.StartedAt), LastActivityAt: nanOr(x.LastActivityAt), Project: x.Project})
		case "forget":
			s.ForgetSession(o.ID)
		}
	}
}

func allViews(s *Stats, at float64) map[string]any {
	return map[string]any{
		"compute":        s.Compute(at),
		"compare":        map[string]any{"today": s.Compare("today", at), "d7": s.Compare("d7", at), "d30": s.Compare("d30", at), "bogus": s.Compare("bogus", at)},
		"providerHealth": map[string]any{"d7": s.ProviderHealth("d7", at), "d30": s.ProviderHealth("d30", at)},
		"projects":       map[string]any{"today": s.Projects("today", at), "7d": s.Projects("7d", at), "30d": s.Projects("30d", at), "all": s.Projects("all", at)},
		"activity":       map[string]any{"a28": s.Activity(28, at), "a7s": s.Activity("7", at), "anull": s.Activity(nil, at), "a200": s.Activity(" 200 ", at)},
		"daily":          map[string]any{"d30": s.Daily(30, at), "d5": s.Daily(5, at), "d90s": s.Daily("90", at)},
		"exportArchive":  s.ExportArchive(at),
	}
}

// roundTrip is JSON.parse(JSON.stringify(v)).
func roundTrip(t testing.TB, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// diff lists the differences between two JSON trees (numbers within 1e-9 relative).
func diff(path string, a, b any, out *[]string) {
	if len(*out) > 30 {
		return
	}
	switch x := a.(type) {
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok {
			*out = append(*out, fmt.Sprintf("%s: got %v want %v", path, short(a), short(b)))
			return
		}
		keys := map[string]bool{}
		for k := range x {
			keys[k] = true
		}
		for k := range y {
			keys[k] = true
		}
		ks := make([]string, 0, len(keys))
		for k := range keys {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		for _, k := range ks {
			av, aok := x[k]
			bv, bok := y[k]
			if aok != bok {
				*out = append(*out, fmt.Sprintf("%s.%s: present got=%v want=%v (%v / %v)", path, k, aok, bok, short(av), short(bv)))
				continue
			}
			diff(path+"."+k, av, bv, out)
		}
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			*out = append(*out, fmt.Sprintf("%s: got %v want %v", path, short(a), short(b)))
			return
		}
		for i := range x {
			diff(fmt.Sprintf("%s[%d]", path, i), x[i], y[i], out)
		}
	case float64:
		y, ok := b.(float64)
		if !ok || math.Abs(x-y) > 1e-9*math.Max(1, math.Max(math.Abs(x), math.Abs(y))) {
			*out = append(*out, fmt.Sprintf("%s: got %v want %v", path, a, b))
		}
	default:
		if a != b {
			*out = append(*out, fmt.Sprintf("%s: got %v want %v", path, short(a), short(b)))
		}
	}
}

func short(v any) string {
	b, _ := json.Marshal(v)
	s := string(b)
	if len(s) > 300 {
		s = s[:300] + "..."
	}
	return s
}

func TestCrossCheckWithJS(t *testing.T) {
	rawOps, err := os.ReadFile("testdata/crosscheck-ops.json")
	if err != nil {
		t.Skip("no cross-check data: ", err)
	}
	rawExp, err := os.ReadFile("testdata/crosscheck-expected.json")
	if err != nil {
		t.Fatal(err)
	}
	var in struct {
		Now  float64 `json:"now"`
		OpsA []jsOp  `json:"opsA"`
		OpsB []jsOp  `json:"opsB"`
	}
	if err := json.Unmarshal(rawOps, &in); err != nil {
		t.Fatal(err)
	}
	var exp map[string]any
	if err := json.Unmarshal(rawExp, &exp); err != nil {
		t.Fatal(err)
	}
	tz := func(v float64) Options { return Options{Now: func() float64 { return in.Now }, TzOffsetMin: &v} }
	check := func(name string, got any) {
		var d []string
		diff(name, roundTrip(t, got), exp[name], &d)
		if len(d) > 0 {
			t.Errorf("%d+ differences:\n%s", len(d), strings.Join(d, "\n"))
		}
	}
	a := New(tz(120))
	applyOps(a, in.OpsA)
	check("A", allViews(a, in.Now))
	// B and C load the archive the JS instance wrote, in its property order (as read from history.json).
	ordered, err := decodeOrdered(rawExp)
	if err != nil {
		t.Fatal(err)
	}
	archJSON, _ := json.Marshal(get(get(ordered, "A"), "exportArchive"))

	b := New(tz(-300))
	b.LoadArchive(archJSON)
	applyOps(b, in.OpsB)
	check("B", allViews(b, in.Now+3*dayMs))

	c := New(tz(120))
	c.LoadArchive(archJSON)
	applyOps(c, in.OpsA[len(in.OpsA)-300:])
	check("C", allViews(c, in.Now))
}
