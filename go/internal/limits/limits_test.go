package limits

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/safe"
)

var bundledPath = filepath.Join("..", "..", "..", "pricing", "limits.json")
var config = LoadConfig(LoadOptions{BundledPath: bundledPath})

const (
	MIN = 60_000.0
	H   = 3_600_000.0
	D   = 86_400_000.0
)

var A = float64(time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC).UnixMilli())
var F = A - 3*H

func ptr(f float64) *float64 { return &f }

// gen is the generic JSON view of v.
func gen(v any) any {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func jeq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(gen(got), gen(want)) {
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(want)
		t.Fatalf("%v\n got  %s\n want %s", msg, g, w)
	}
}

type win5 struct{ pct, resetsAt float64 }

func mkAccount(fetchedAt float64, five, seven *win5, localShare float64, tier string) *Account {
	ws := map[string]ClaudeWindow{}
	if five != nil {
		ws["five_hour"] = ClaudeWindow{Pct: five.pct, ResetsAt: five.resetsAt, StartedAt: nan}
	}
	if seven != nil {
		ws["seven_day"] = ClaudeWindow{Pct: seven.pct, ResetsAt: seven.resetsAt, StartedAt: seven.resetsAt - 7*D}
	}
	return &Account{Tier: tier, Reading: &ClaudeReading{FetchedAtMs: fetchedAt, Windows: ws, LocalShare: localShare}}
}

func defReading() *Account {
	return mkAccount(F, &win5{20, F + 2*H}, &win5{10, F + 3*D}, 1, "default_claude_max_5x")
}

type rig struct {
	l   *Limits
	k   int
	clk *float64
}

func engine(acct *Account, at float64, state any) *rig {
	clk := at
	r := &rig{clk: &clk}
	r.l = New(Options{Now: func() float64 { return *r.clk }, Config: config, State: state, ReadClaudeAccount: func() *Account { return acct }, DataSince: ptr(A - 30*D)})
	return r
}

func (r *rig) use(ts, usd float64, harness, provider string) {
	if harness == "" {
		harness = "claude"
	}
	if provider == "" {
		provider = "anthropic"
	}
	r.l.AddUsage(Usage{Key: fmt.Sprintf("u%d", r.k), Ts: ts, Harness: harness, Provider: provider, APIEquivalentUsd: usd})
	r.k++
}

func prov(p map[string]any, id string) map[string]any {
	for _, x := range p["providers"].([]any) {
		if m := x.(map[string]any); m["id"] == id {
			return m
		}
	}
	return nil
}

func win(pv map[string]any, id string) map[string]any {
	for _, x := range pv["windows"].([]any) {
		if m := x.(map[string]any); m["id"] == id {
			return m
		}
	}
	return nil
}

func seedCalibration(r *rig) {
	r.use(F-2*H, 10, "", "")
	r.use(F-2*D, 40, "", "")
}

func TestParseClaudeAccount(t *testing.T) {
	iso := func(ms float64) string { return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02T15:04:05.000Z") }
	j := gen(map[string]any{
		"oauthAccount": map[string]any{"organizationRateLimitTier": "default_claude_max_5x", "emailAddress": "someone@example.invalid", "accountUuid": "acct-1"},
		"userID":       "secret-user-id",
		"projects":     map[string]any{"/work/x": map[string]any{"history": []any{"prompt text"}}},
		"cachedUsageUtilization": map[string]any{
			"fetchedAtMs": F, "accountUuid": "acct-1",
			"utilization": map[string]any{
				"five_hour":           map[string]any{"utilization": 45, "resets_at": iso(F + 2*H), "used_dollars": nil},
				"seven_day":           map[string]any{"utilization": 43, "resets_at": iso(F + 2*D)},
				"seven_day_breakdown": map[string]any{"window_started_at": iso(F - 5*D), "rows": []any{map[string]any{"key": "claude_code", "percent": 95, "percent_of_limit": 41}, map[string]any{"key": "chat", "percent": 5, "percent_of_limit": 2}}},
				"spend":               map[string]any{"disclaimer": "text"},
			},
		},
	})
	r := ParseClaudeAccount(j)
	if r.Tier != "default_claude_max_5x" || r.Reading.FetchedAtMs != F {
		t.Fatal(r)
	}
	jeq(t, r.Reading.Windows["five_hour"].Map(), map[string]any{"pct": 45, "resetsAt": F + 2*H})
	jeq(t, r.Reading.Windows["seven_day"].Map(), map[string]any{"pct": 43, "resetsAt": F + 2*D, "startedAt": F - 5*D})
	if r.Reading.LocalShare != math.Round((41.0/43)*1e4)/1e4 {
		t.Fatal(r.Reading.LocalShare)
	}
	b, _ := json.Marshal(r)
	for _, leak := range []string{"example.invalid", "acct-1", "secret-user-id", "prompt text", "/work/x", "disclaimer"} {
		if strings.Contains(string(b), leak) {
			t.Fatal(leak)
		}
	}
	if ParseClaudeAccount(map[string]any{}) != nil || ParseClaudeAccount(gen(map[string]any{"oauthAccount": map[string]any{"organizationRateLimitTier": "bad tier; rm -rf"}})) != nil || ParseClaudeAccount(nil) != nil {
		t.Fatal("expected nil")
	}
}

func TestClaudeCalibratedEstimate(t *testing.T) {
	r := engine(defReading(), A, nil)
	seedCalibration(r)
	r.use(A-30*MIN, 3, "", "")
	r.l.MarkReady()
	c := prov(r.l.Compute(A, ComputeOptions{}), "claude")
	if c["source"] != "estimate" || c["asOf"] != F {
		t.Fatal(c)
	}
	jeq(t, c["plan"], map[string]any{"name": "Max 5x", "monthlyUsd": 100})
	if !regexp.MustCompile(`last official reading 3 h ago`).MatchString(c["note"].(string)) {
		t.Fatal(c["note"])
	}
	five := win(c, "five_hour")
	if five["estimated"] != true || five["resetsAt"] != float64(time.Date(2026, 1, 20, 16, 0, 0, 0, time.UTC).UnixMilli()) || five["usedPct"] != 6.0 || five["localUsd"] != 3.0 {
		t.Fatal(five)
	}
	jeq(t, five["projection"], map[string]any{"pctPerHour": 6, "fullAt": nil})
	seven := win(c, "seven_day")
	if seven["usedPct"] != 10.6 || seven["resetsAt"] != F+3*D {
		t.Fatal(seven)
	}
	jeq(t, c["value"], map[string]any{"apiEquivalentUsd30d": 53, "planUsd": 100})
}

func TestClaudeProjectionFill(t *testing.T) {
	r := engine(defReading(), A, nil)
	seedCalibration(r)
	r.use(A-20*MIN, 43, "", "")
	r.l.MarkReady()
	five := win(prov(r.l.Compute(A, ComputeOptions{}), "claude"), "five_hour")
	p := five["projection"].(map[string]any)
	if five["usedPct"] != 86.0 || p["pctPerHour"] != 86.0 || p["fullAt"] != math.Round(A+(14.0/86)*H) {
		t.Fatal(five)
	}
}

func TestClaudeFreshOfficial(t *testing.T) {
	at := F + 2*MIN
	r := engine(defReading(), at, nil)
	seedCalibration(r)
	r.l.MarkReady()
	c := prov(r.l.Compute(at, ComputeOptions{}), "claude")
	if c["source"] != "official" || c["note"] != nil {
		t.Fatal(c)
	}
	var got [][]any
	for _, w := range c["windows"].([]any) {
		m := w.(map[string]any)
		got = append(got, []any{m["id"], m["usedPct"], m["estimated"]})
	}
	jeq(t, got, [][]any{{"five_hour", 20, false}, {"seven_day", 10, false}})
}

func TestClaudeUncoveredRejected(t *testing.T) {
	r := engine(mkAccount(F, &win5{45, F + 2*H}, &win5{10, F + 3*D}, 1, "default_claude_max_5x"), A, nil)
	r.use(F-2*D, 5, "", "")
	r.use(A-10*MIN, 30, "", "")
	r.l.MarkReady()
	c := prov(r.l.Compute(A, ComputeOptions{}), "claude")
	if !strings.Contains(c["note"].(string), "not in local transcripts") {
		t.Fatal(c["note"])
	}
	var got [][]any
	for _, w := range c["windows"].([]any) {
		m := w.(map[string]any)
		got = append(got, []any{m["usedPct"], m["estimated"]})
	}
	jeq(t, got, [][]any{{nil, true}, {10, true}})
	if c["source"] != "estimate" || win(c, "five_hour")["localUsd"] != 30.0 {
		t.Fatal(c)
	}
	jeq(t, r.l.ExportState()["claude"].(map[string]any)["samples"], map[string]any{"five_hour": []any{}, "seven_day": []any{}})
}

func samplesOf(l *Limits, w string) []any {
	return gen(l.ExportState()).(map[string]any)["claude"].(map[string]any)["samples"].(map[string]any)[w].([]any)
}

func TestClaudeWeekUnderCovered(t *testing.T) {
	r := engine(mkAccount(F, &win5{20, F + 2*H}, &win5{60, F + 3*D}, 1, "default_claude_max_5x"), A, nil)
	r.use(F-2*H, 10, "", "")
	r.l.MarkReady()
	r.l.Compute(A, ComputeOptions{})
	if len(samplesOf(r.l, "five_hour")) != 1 || len(samplesOf(r.l, "seven_day")) != 0 {
		t.Fatal(r.l.ExportState())
	}
}

func TestClaudeFarAbove100(t *testing.T) {
	r := engine(defReading(), A, nil)
	seedCalibration(r)
	r.use(A-10*MIN, 500, "", "")
	r.l.MarkReady()
	five := win(prov(r.l.Compute(A, ComputeOptions{}), "claude"), "five_hour")
	if five["usedPct"] != nil || five["projection"] != nil {
		t.Fatal(five)
	}
}

func TestClaudeCalibrationOnceAndRestart(t *testing.T) {
	r := engine(defReading(), A, nil)
	seedCalibration(r)
	r.l.Compute(A, ComputeOptions{})
	if len(samplesOf(r.l, "five_hour")) != 0 {
		t.Fatal("not before ready")
	}
	r.l.MarkReady()
	r.l.Compute(A, ComputeOptions{})
	r.l.Compute(A+1, ComputeOptions{})
	st := gen(r.l.ExportState())
	if len(samplesOf(r.l, "five_hour")) != 1 || st.(map[string]any)["claude"].(map[string]any)["tier"] != "default_claude_max_5x" {
		t.Fatal(st)
	}
	l2 := New(Options{Now: func() float64 { return A }, Config: config, State: st, DataSince: ptr(A - 30*D)})
	l2.AddUsage(Usage{Key: "x", Ts: A - 30*MIN, Harness: "claude", Provider: "anthropic", APIEquivalentUsd: 3})
	l2.MarkReady()
	c := prov(l2.Compute(A, ComputeOptions{}), "claude")
	if win(c, "five_hour")["usedPct"] != 6.0 || c["asOf"] != F || len(samplesOf(l2, "five_hour")) != 1 {
		t.Fatal(c)
	}
}

func TestAddUsageReplaceByKey(t *testing.T) {
	r := engine(defReading(), A, nil)
	for i := 0; i < 3; i++ {
		r.l.AddUsage(Usage{Key: "same", Ts: A - 10*MIN, Harness: "claude", Provider: "anthropic", APIEquivalentUsd: 2})
	}
	r.l.MarkReady()
	if prov(r.l.Compute(A, ComputeOptions{}), "claude")["value"].(map[string]any)["apiEquivalentUsd30d"] != 2.0 {
		t.Fatal()
	}
}

func TestClaudeNoneAndLocal(t *testing.T) {
	none := New(Options{Now: func() float64 { return A }, Config: config})
	if prov(none.Compute(A, ComputeOptions{}), "claude") != nil {
		t.Fatal()
	}
	r := engine(nil, A, nil)
	r.use(A-10*MIN, 1, "", "")
	r.l.MarkReady()
	c := prov(r.l.Compute(A, ComputeOptions{}), "claude")
	if c["source"] != "local" || c["plan"] != nil || c["value"] != nil || !strings.Contains(c["note"].(string), "No official reading") {
		t.Fatal(c)
	}
}

func codexEv(ts, pct, reset float64, plan string, secondary bool) event.Event {
	lr := &event.LimitsReading{Provider: "codex", Primary: &event.LimitWindow{UsedPct: pct, WindowMinutes: 300, ResetsAt: ptr(reset)}}
	if plan != "" {
		lr.PlanType = &plan
	}
	if secondary {
		lr.Secondary = &event.LimitWindow{UsedPct: 30, WindowMinutes: 10080, ResetsAt: ptr(A + 3*D)}
	}
	return event.Event{Ts: ts, Type: "limits", Limits: lr}
}

func TestCodex(t *testing.T) {
	r := engine(nil, A, nil)
	reset := A + 2*H
	r.l.Observe(codexEv(A-60*MIN, 10, reset, "plus", true))
	r.l.Observe(codexEv(A-30*MIN, 15, reset, "plus", true))
	r.use(A-30*MIN, 4, "codex", "openai")
	r.l.MarkReady()
	c := prov(r.l.Compute(A, ComputeOptions{}), "codex")
	if c["source"] != "transcript" || c["asOf"] != A-30*MIN {
		t.Fatal(c)
	}
	jeq(t, c["plan"], map[string]any{"name": "Plus", "monthlyUsd": 20})
	jeq(t, c["value"], map[string]any{"apiEquivalentUsd30d": 4, "planUsd": 20})
	p := win(c, "primary")
	jeq(t, []any{p["label"], p["usedPct"], p["estimated"], p["resetsAt"], p["windowMs"]}, []any{"5-hour", 15, false, reset, 5 * H})
	pr := p["projection"].(map[string]any)
	if pr["pctPerHour"] != 10.0 || pr["fullAt"] != nil {
		t.Fatal(pr)
	}
	if win(c, "secondary")["label"] != "Weekly" {
		t.Fatal()
	}
	p2 := win(prov(r.l.Compute(reset+MIN, ComputeOptions{}), "codex"), "primary")
	jeq(t, []any{p2["usedPct"], p2["estimated"], p2["resetsAt"]}, []any{0, true, reset + 5*H})
	l2 := New(Options{Now: func() float64 { return A }, Config: config, State: gen(r.l.ExportState())})
	if win(prov(l2.Compute(A, ComputeOptions{}), "codex"), "primary")["usedPct"] != 15.0 {
		t.Fatal()
	}
}

func TestCodexPresentNoReading(t *testing.T) {
	l := New(Options{Now: func() float64 { return A }, Config: config})
	if prov(l.Compute(A, ComputeOptions{}), "codex") != nil {
		t.Fatal()
	}
	c := prov(l.Compute(A, ComputeOptions{Present: func(h string) bool { return h == "codex" }}), "codex")
	if c["source"] != "none" || len(c["windows"].([]any)) != 0 || !strings.Contains(c["note"].(string), "No rate-limit reading") {
		t.Fatal(c)
	}
}

func TestAntigravity(t *testing.T) {
	l := New(Options{Now: func() float64 { return A }, Config: config})
	if prov(l.Compute(A, ComputeOptions{}), "agy") != nil {
		t.Fatal()
	}
	g := prov(l.Compute(A, ComputeOptions{Present: func(h string) bool { return h == "agy" }}), "agy")
	jeq(t, g, map[string]any{"id": "agy", "label": "Antigravity", "plan": nil, "source": "none", "asOf": nil, "note": "no local limit data", "windows": []any{}, "rates": []any{}, "value": nil})
}

func TestRates(t *testing.T) {
	r := engine(nil, A, nil)
	if prov(r.l.Compute(A, ComputeOptions{}), "nvidia-nim") != nil {
		t.Fatal()
	}
	for i := 0; i < 7; i++ {
		r.use(A-float64(i)*5000, 0, "omp", "nvidia-nim")
	}
	r.use(A-61_000, 0, "omp", "nvidia")
	r.use(A-10_000, 0, "omp", "mistral")
	n := prov(r.l.Compute(A, ComputeOptions{}), "nvidia-nim")
	if n["source"] != "local" {
		t.Fatal(n)
	}
	jeq(t, n["rates"], []any{map[string]any{"id": "rpm", "label": "Requests / min", "used": 7, "cap": 40, "windowMs": 60_000}})
}

func keysOf(m map[string]any) []string {
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

func TestPayloadShape(t *testing.T) {
	r := engine(defReading(), A, nil)
	seedCalibration(r)
	r.use(A-5*MIN, 1, "omp", "nvidia-nim")
	r.l.Observe(event.Event{Ts: A - MIN, Limits: &event.LimitsReading{Provider: "codex", PlanType: func() *string { s := "mystery"; return &s }(), Primary: &event.LimitWindow{UsedPct: 1, WindowMinutes: 300, ResetsAt: ptr(A + H)}}})
	r.l.MarkReady()
	p := r.l.Compute(A, ComputeOptions{Present: func(string) bool { return true }})
	if p["generatedAt"] != A {
		t.Fatal()
	}
	for _, x := range p["providers"].([]any) {
		m := x.(map[string]any)
		jeq(t, keysOf(m), []string{"asOf", "id", "label", "note", "plan", "rates", "source", "value", "windows"})
		switch m["source"] {
		case "official", "estimate", "transcript", "local", "none":
		default:
			t.Fatal(m["source"])
		}
		for _, w := range m["windows"].([]any) {
			jeq(t, keysOf(w.(map[string]any)), []string{"ageMs", "estimated", "id", "label", "localUsd", "planning", "projection", "resetsAt", "source", "usedPct", "windowMs"})
		}
	}
	codex := prov(p, "codex")
	if codex["plan"] != nil || !strings.Contains(codex["note"].(string), "mystery") {
		t.Fatal(codex)
	}
	flat := SummarizeLimits(p)
	if len(flat) < 3 {
		t.Fatal(flat)
	}
	found := false
	for _, f := range flat {
		m := f.(map[string]any)
		var ks []string
		for _, k := range keysOf(m) {
			if k != "source" {
				ks = append(ks, k)
			}
		}
		jeq(t, ks, []string{"estimated", "id", "label", "resetsAt", "usedPct", "window"})
		if m["id"] == "claude" && m["window"] == "five_hour" && m["label"] == "Claude · 5-hour" {
			found = true
		}
	}
	if !found {
		t.Fatal(flat)
	}
}

func TestLoadConfigOverride(t *testing.T) {
	dir := t.TempDir()
	over := filepath.Join(dir, "limits.json")
	os.WriteFile(over, []byte(`{"providers":{"claude":{"plans":{"custom_tier":{"name":"Team","monthlyUsd":30}}}},"rates":[{"id":"nvidia-nim","label":"NIM","providers":["nvidia-nim"],"perMinute":100}]}`), 0o644)
	c := LoadConfig(LoadOptions{BundledPath: bundledPath, OverridePath: over})
	plans := asMap(asMap(c.Providers["claude"])["plans"])
	if asMap(plans["custom_tier"])["monthlyUsd"] != 30.0 || asMap(plans["default_claude_max_5x"])["monthlyUsd"] != 100.0 {
		t.Fatal(plans)
	}
	if len(c.Rates) != 1 || c.Rates[0]["perMinute"] != 100.0 {
		t.Fatal(c.Rates)
	}
	jeq(t, c.ProviderIDs, []string{"claude", "codex", "opencode-go", "agy"})
	m := LoadConfig(LoadOptions{BundledPath: bundledPath, OverridePath: filepath.Join(dir, "missing.json")})
	if len(m.Warnings) != 0 {
		t.Fatal(m.Warnings)
	}
	// R67-01: null does not throw; a BOM is tolerated
	os.WriteFile(over, []byte("null"), 0o644)
	if l := LoadConfig(LoadOptions{OverridePath: over}); l == nil {
		t.Fatal()
	}
	os.WriteFile(over, []byte("\uFEFF{\"providers\":{\"x\":{\"live\":false}}}"), 0o644)
	for _, w := range LoadConfig(LoadOptions{OverridePath: over}).Warnings {
		if strings.Contains(w, "unreadable") {
			t.Fatal(w)
		}
	}
	os.WriteFile(over, []byte("{bad"), 0o644)
	if ws := LoadConfig(LoadOptions{OverridePath: over}).Warnings; len(ws) != 1 || !strings.Contains(ws[0], "override limits unreadable") {
		t.Fatal(ws)
	}
}

func TestAccountReader(t *testing.T) {
	home := t.TempDir()
	if r, err := filepath.EvalSymlinks(home); err == nil {
		home = r
	}
	env := adapters.Env{Home: home}
	if !safe.IsAllowedPath("claude-account", filepath.Join(home, ".claude.json"), env) {
		t.Fatal("allowed")
	}
	for _, other := range []string{filepath.Join(home, ".claude", "settings.json"), filepath.Join(home, ".claude.json.backup"), filepath.Join(home, "x", ".claude.json")} {
		if safe.IsAllowedPath("claude-account", other, env) {
			t.Fatal(other)
		}
	}
	tt := 0.0
	read := NewClaudeAccountReader(AccountReaderOptions{Home: home, Env: &env, MinIntervalMs: ptr(0), Now: func() float64 { tt++; return tt }})
	if read() != nil {
		t.Fatal("missing file")
	}
	f := filepath.Join(home, ".claude.json")
	os.WriteFile(f, []byte(`{"projects":{"/x":[1,2,{"a":"b"}]},"oauthAccount":{"organizationRateLimitTier":"default_claude_max_20x","emailAddress":"x@example.invalid"}}`), 0o644)
	jeq(t, read(), map[string]any{"tier": "default_claude_max_20x", "reading": nil})
	os.WriteFile(f, []byte("{not json"), 0o644)
	future := time.Now().Add(5 * time.Second)
	os.Chtimes(f, future, future)
	if read() != nil {
		t.Fatal("corrupt")
	}
	real := filepath.Join(home, "elsewhere.json")
	os.WriteFile(real, []byte(`{"oauthAccount":{"organizationRateLimitTier":"default_claude_max_5x"}}`), 0o644)
	os.Remove(f)
	if err := os.Symlink(real, f); err == nil {
		if read() != nil {
			t.Fatal("symlink")
		}
	}
}

// ---------------------------------------------------------------- limits-live (A5..A7)

func cfgNet(n map[string]bool, live *bool) *Config { return &Config{Network: n, Live: live} }

func TestResolveNetworkSwitches(t *testing.T) {
	on := Switches{true, true, true}
	off := Switches{}
	f := false
	tr := true
	cases := []struct {
		c    *Config
		env  map[string]string
		demo bool
		want Switches
	}{
		{&Config{}, map[string]string{}, false, on},
		{nil, nil, false, on},
		{cfgNet(nil, &f), nil, false, Switches{false, true, true}},
		{cfgNet(map[string]bool{"live": false}, nil), nil, false, Switches{false, true, true}},
		{cfgNet(map[string]bool{"prices": false}, nil), nil, false, Switches{true, false, true}},
		{cfgNet(map[string]bool{"status": false}, nil), nil, false, Switches{true, true, false}},
		{cfgNet(map[string]bool{"live": false, "prices": false, "status": false}, nil), nil, false, off},
		{&Config{}, map[string]string{"KULIS_LIVE_LIMITS": "0"}, false, Switches{false, true, true}},
		{&Config{}, map[string]string{"KULIS_NET": "0"}, false, off},
		{&Config{}, nil, true, off},
		{cfgNet(map[string]bool{"live": true, "prices": true, "status": true}, &tr), nil, true, off},
		{cfgNet(map[string]bool{"live": true}, nil), map[string]string{"KULIS_NET": "0"}, false, off},
	}
	for i, c := range cases {
		if got := ResolveNetworkSwitches(c.c, c.env, c.demo); got != c.want {
			t.Fatal(i, got)
		}
	}
	dir := t.TempDir()
	b := filepath.Join(dir, "bundled.json")
	raw, _ := os.ReadFile(bundledPath)
	var bundled map[string]any
	json.Unmarshal(raw, &bundled)
	bundled["network"] = map[string]any{"live": true, "prices": true, "status": false}
	bb, _ := json.Marshal(bundled)
	os.WriteFile(b, bb, 0o644)
	o := filepath.Join(dir, "override.json")
	os.WriteFile(o, []byte(`{"network":{"status":true,"prices":false}}`), 0o644)
	if got := ResolveNetworkSwitches(LoadConfig(LoadOptions{BundledPath: b, OverridePath: o}), nil, false); got != (Switches{true, false, true}) {
		t.Fatal(got)
	}
	os.WriteFile(o, []byte(`{"live":false}`), 0o644)
	if ResolveNetworkSwitches(LoadConfig(LoadOptions{BundledPath: b, OverridePath: o}), nil, false).Live {
		t.Fatal()
	}
	if ResolveNetworkSwitches(config, nil, false) != on {
		t.Fatal()
	}
}

func TestResolveClaudeTokenRefresh(t *testing.T) {
	f := false
	if !ResolveClaudeTokenRefresh(&Config{}, nil, false) ||
		ResolveClaudeTokenRefresh(cfgNet(map[string]bool{"claudeTokenRefresh": false}, nil), nil, false) ||
		!ResolveClaudeTokenRefresh(cfgNet(map[string]bool{"claudeTokenRefresh": true}, nil), nil, false) ||
		ResolveClaudeTokenRefresh(&Config{}, map[string]string{"KULIS_CLAUDE_TOKEN_REFRESH": "0"}, false) ||
		ResolveClaudeTokenRefresh(&Config{}, map[string]string{"KULIS_CLAUDE_TOKEN_REFRESH": "off"}, false) ||
		ResolveClaudeTokenRefresh(&Config{}, map[string]string{"KULIS_LIVE_LIMITS": "0"}, false) ||
		ResolveClaudeTokenRefresh(cfgNet(nil, &f), nil, false) ||
		ResolveClaudeTokenRefresh(cfgNet(map[string]bool{"live": false, "claudeTokenRefresh": true}, nil), nil, false) ||
		ResolveClaudeTokenRefresh(&Config{}, map[string]string{"KULIS_NET": "0"}, false) ||
		ResolveClaudeTokenRefresh(&Config{}, nil, true) {
		t.Fatal()
	}
	o := filepath.Join(t.TempDir(), "limits.json")
	os.WriteFile(o, []byte(`{"network":{"claudeTokenRefresh":false}}`), 0o644)
	if ResolveClaudeTokenRefresh(LoadConfig(LoadOptions{OverridePath: o}), nil, false) {
		t.Fatal()
	}
}

func liveClaude(five, seven *win5) map[string]any {
	ws := map[string]any{}
	if five != nil {
		ws["five_hour"] = map[string]any{"pct": five.pct, "resetsAt": five.resetsAt}
	}
	if seven != nil {
		ws["seven_day"] = map[string]any{"pct": seven.pct, "resetsAt": seven.resetsAt, "startedAt": seven.resetsAt - 7*D}
	}
	out := map[string]any{"windows": ws, "localShare": 1}
	for k, v := range ws {
		out[k] = v
	}
	return out
}

func liveCodex(pct, resetsAt float64) map[string]any {
	return map[string]any{"provider": "codex", "planType": "plus",
		"primary":   map[string]any{"usedPct": pct, "windowMinutes": 300, "resetsAt": resetsAt},
		"secondary": map[string]any{"usedPct": 30, "windowMinutes": 10080, "resetsAt": A + 3*D}}
}

func codexEvOf(ts float64, m map[string]any) event.Event {
	w := func(v any) *event.LimitWindow {
		x := v.(map[string]any)
		return &event.LimitWindow{UsedPct: numOf(x["usedPct"]), WindowMinutes: numOf(x["windowMinutes"]), ResetsAt: ptr(numOf(x["resetsAt"]))}
	}
	p := m["planType"].(string)
	return event.Event{Ts: ts, Limits: &event.LimitsReading{Provider: "codex", PlanType: &p, Primary: w(m["primary"]), Secondary: w(m["secondary"])}}
}

func TestA6ClaudeLiveRecalibrates(t *testing.T) {
	r := engine(mkAccount(F, &win5{20, F + 2*H}, &win5{10, F + 3*D}, 1, "default_claude_max_5x"), A, nil)
	r.use(A-2*H, 20, "", "")
	r.l.MarkReady()
	before := win(prov(r.l.Compute(A, ComputeOptions{}), "claude"), "five_hour")
	if before["planning"].(map[string]any)["remainingUsd"] != nil {
		t.Fatal(before)
	}
	if !r.l.IngestLive("claude", liveClaude(&win5{40, A + 2*H}, nil), A) {
		t.Fatal()
	}
	after := win(prov(r.l.Compute(A, ComputeOptions{}), "claude"), "five_hour")
	pl := after["planning"].(map[string]any)
	if after["usedPct"] != 40.0 || pl["remainingPct"] != 60.0 {
		t.Fatal(after)
	}
	ru, ok := pl["remainingUsd"].(float64)
	if !ok || math.Abs(ru-30) >= 1.5 {
		t.Fatal(pl)
	}
	if r.l.IngestLive("claude", liveClaude(&win5{90, A + 2*H}, nil), A-MIN) || r.l.IngestLive("claude", liveClaude(&win5{91, A + 2*H}, nil), A) {
		t.Fatal("older/equal accepted")
	}
	if win(prov(r.l.Compute(A, ComputeOptions{}), "claude"), "five_hour")["usedPct"] != 40.0 {
		t.Fatal()
	}
	if !r.l.IngestLive("claude", liveClaude(&win5{50, A + 2*H}, nil), A+MIN) {
		t.Fatal()
	}
	if win(prov(r.l.Compute(A+MIN, ComputeOptions{}), "claude"), "five_hour")["usedPct"] != 50.0 {
		t.Fatal()
	}
}

func TestA6LiveOlderThanAccount(t *testing.T) {
	r := engine(defReading(), A, nil)
	r.l.MarkReady()
	if r.l.IngestLive("claude", liveClaude(&win5{40, A + 2*H}, nil), F-H) {
		t.Fatal()
	}
	if prov(r.l.Compute(A, ComputeOptions{}), "claude")["asOf"] != F {
		t.Fatal()
	}
}

func TestA6Garbage(t *testing.T) {
	r := engine(nil, A, nil)
	r.l.MarkReady()
	for _, bad := range []any{nil, 5, "x", map[string]any{}, map[string]any{"windows": map[string]any{}}} {
		r.l.IngestLive("claude", bad, A)
	}
	r.l.IngestLive("nope", liveClaude(&win5{40, A + 2*H}, nil), A)
	r.l.IngestLive("claude", liveClaude(&win5{150, A + 2*H}, &win5{12, A + 3*D}), A)
	c := prov(r.l.Compute(A, ComputeOptions{}), "claude")
	if c != nil {
		if five := win(c, "five_hour"); five != nil && five["usedPct"] != nil {
			if u := five["usedPct"].(float64); u < 0 || u > 100 {
				t.Fatal(u)
			}
		}
	}
}

func TestA6CodexNewestWins(t *testing.T) {
	reset := A + 2*H
	T := A - 10*MIN
	r := engine(nil, A, nil)
	r.l.MarkReady()
	primary := func(l *Limits) any { return win(prov(l.Compute(A, ComputeOptions{}), "codex"), "primary")["usedPct"] }
	if !r.l.IngestLive("codex", liveCodex(50, reset), T) || primary(r.l) != 50.0 {
		t.Fatal()
	}
	r.l.Observe(codexEvOf(T+1000, liveCodex(60, reset)))
	if primary(r.l) != 60.0 {
		t.Fatal()
	}
	r.l.IngestLive("codex", liveCodex(10, reset), T-5000)
	if primary(r.l) != 60.0 {
		t.Fatal()
	}
	r2 := engine(nil, A, nil)
	r2.l.MarkReady()
	r2.l.Observe(codexEvOf(T, liveCodex(30, reset)))
	r2.l.IngestLive("codex", liveCodex(99, reset), T-1000)
	if primary(r2.l) != 30.0 {
		t.Fatal()
	}
	r2.l.IngestLive("codex", liveCodex(77, reset), T)
	if primary(r2.l) != 30.0 {
		t.Fatal()
	}
}

var planKeys = []string{"exhaustsBeforeReset", "projectedFullAt", "remainingPct", "remainingUsd", "resetsAt", "typicalSessions"}

func TestA7ClaudeSources(t *testing.T) {
	if LiveFreshMs != 900000 {
		t.Fatal()
	}
	r := engine(nil, A, nil)
	r.use(A-2*H, 20, "", "")
	r.l.MarkReady()
	r.l.IngestLive("claude", liveClaude(&win5{40, A + 2*H}, &win5{12, A + 3*D}), A)
	for _, w := range prov(r.l.Compute(A+5*MIN, ComputeOptions{}), "claude")["windows"].([]any) {
		m := w.(map[string]any)
		if m["source"] != "live" || m["ageMs"] != 5*MIN {
			t.Fatal(m)
		}
		jeq(t, keysOf(m["planning"].(map[string]any)), planKeys)
	}
	five := win(prov(r.l.Compute(A+20*MIN, ComputeOptions{}), "claude"), "five_hour")
	if five["source"] != "cached" || five["ageMs"] != 20*MIN {
		t.Fatal(five)
	}
	if win(prov(r.l.Compute(A+14*MIN+59_000, ComputeOptions{}), "claude"), "five_hour")["source"] != "live" ||
		win(prov(r.l.Compute(A+15*MIN, ComputeOptions{}), "claude"), "five_hour")["source"] != "cached" {
		t.Fatal()
	}
	// estimated stays false while source is live, then cached + estimated
	for _, age := range []float64{MIN, 6 * MIN, 10 * MIN, 14*MIN + 59_000} {
		for _, w := range prov(r.l.Compute(A+age, ComputeOptions{}), "claude")["windows"].([]any) {
			m := w.(map[string]any)
			if m["source"] != "live" || m["estimated"] != false {
				t.Fatal(age, m)
			}
		}
	}
	for _, w := range prov(r.l.Compute(A+20*MIN, ComputeOptions{}), "claude")["windows"].([]any) {
		m := w.(map[string]any)
		if m["source"] != "cached" || m["estimated"] != true {
			t.Fatal(m)
		}
	}
}

func TestA7AccountCachedAndEstimated(t *testing.T) {
	r := engine(defReading(), A, nil)
	r.use(F-2*H, 10, "", "")
	r.use(F-2*D, 40, "", "")
	r.l.MarkReady()
	for _, w := range prov(r.l.Compute(F+2*MIN, ComputeOptions{}), "claude")["windows"].([]any) {
		m := w.(map[string]any)
		if m["source"] != "cached" || m["estimated"] != false || m["ageMs"] != 2*MIN {
			t.Fatal(m)
		}
	}
	r.use(A-30*MIN, 3, "", "")
	later := prov(r.l.Compute(A, ComputeOptions{}), "claude")
	est := 0
	for _, w := range later["windows"].([]any) {
		m := w.(map[string]any)
		if m["estimated"] == true {
			est++
		}
		if (m["source"] == "estimated") != (m["estimated"] == true) {
			t.Fatal(m)
		}
		jeq(t, keysOf(m["planning"].(map[string]any)), planKeys)
	}
	if est < 1 {
		t.Fatal()
	}
}

func TestA7CodexSources(t *testing.T) {
	reset := A + 2*H
	r := engine(nil, A, nil)
	r.l.Observe(codexEvOf(A-30*MIN, liveCodex(15, reset)))
	r.l.MarkReady()
	p := win(prov(r.l.Compute(A, ComputeOptions{}), "codex"), "primary")
	if p["source"] != "cached" || p["ageMs"] != 30*MIN {
		t.Fatal(p)
	}
	r.l.IngestLive("codex", liveCodex(20, reset), A-2*MIN)
	p = win(prov(r.l.Compute(A, ComputeOptions{}), "codex"), "primary")
	if p["source"] != "live" || p["ageMs"] != 2*MIN || p["usedPct"] != 20.0 || p["planning"].(map[string]any)["remainingPct"] != 80.0 {
		t.Fatal(p)
	}
	p = win(prov(r.l.Compute(reset+MIN, ComputeOptions{}), "codex"), "primary")
	if p["estimated"] != true || p["source"] != "estimated" {
		t.Fatal(p)
	}
}

func TestA7MedianSessionUsd(t *testing.T) {
	r := engine(nil, A, nil)
	r.use(A-2*H, 20, "", "")
	r.l.MarkReady()
	r.l.IngestLive("claude", liveClaude(&win5{40, A + 2*H}, nil), A)
	w := win(prov(r.l.Compute(A, ComputeOptions{MedianSessionUsd: map[string]float64{"claude": 5}}), "claude"), "five_hour")
	pl := w["planning"].(map[string]any)
	ru := pl["remainingUsd"].(float64)
	if pl["typicalSessions"] != math.Floor(ru/5) {
		t.Fatal(pl)
	}
	if win(prov(r.l.Compute(A, ComputeOptions{}), "claude"), "five_hour")["planning"].(map[string]any)["typicalSessions"] != nil {
		t.Fatal()
	}
}

func TestA7ExportStateRoundTrip(t *testing.T) {
	r := engine(nil, A, nil)
	r.use(A-2*H, 20, "", "")
	r.l.MarkReady()
	r.l.IngestLive("claude", liveClaude(&win5{40, A + 2*H}, &win5{12, A + 3*D}), A)
	r.l.IngestLive("codex", liveCodex(20, A+2*H), A)
	r.l.Compute(A, ComputeOptions{})
	st := r.l.ExportState()
	round := gen(st)
	jeq(t, round, st)
	l2 := New(Options{Now: func() float64 { return A }, Config: config, State: round, DataSince: ptr(A - 30*D)})
	l2.MarkReady()
	if win(prov(l2.Compute(A, ComputeOptions{}), "claude"), "five_hour")["usedPct"] != 40.0 || win(prov(l2.Compute(A, ComputeOptions{}), "codex"), "primary")["usedPct"] != 20.0 {
		t.Fatal()
	}
}

func TestLimitsChangeKey(t *testing.T) {
	r := engine(nil, A, nil)
	r.use(A-2*H, 20, "", "")
	r.l.MarkReady()
	r.l.IngestLive("claude", liveClaude(&win5{40, A + 2*H}, &win5{12, A + 3*D}), A)
	k1 := LimitsChangeKey(r.l.Compute(A+MIN, ComputeOptions{}))
	k2 := LimitsChangeKey(r.l.Compute(A+2*MIN, ComputeOptions{}))
	if k1 != k2 || k1 == "" {
		t.Fatal(k1, k2)
	}
	if k3 := LimitsChangeKey(r.l.Compute(A+20*MIN, ComputeOptions{})); k3 == k1 {
		t.Fatal("source flip must change the key")
	}
	if strings.Contains(k1, "generatedAt") || strings.Contains(k1, "ageMs") {
		t.Fatal(k1)
	}
}

// ---------------------------------------------------------------- OpenCode Go

var T0 = float64(time.Date(2026, 12, 19, 15, 0, 0, 0, time.UTC).UnixMilli())

var goCfg = &Config{Providers: map[string]any{"opencode-go": map[string]any{"label": "OpenCode Go", "usage": []any{map[string]any{"provider": "opencode-go"}}}}, ProviderIDs: []string{"opencode-go"}}

func goReadingOf(rolling, weekly, monthly, at float64) map[string]any {
	return map[string]any{"windows": map[string]any{
		"rolling": map[string]any{"pct": rolling, "resetsAt": at + 4*H},
		"weekly":  map[string]any{"pct": weekly, "resetsAt": at + 2*D},
		"monthly": map[string]any{"pct": monthly, "resetsAt": at + 20*D},
	}}
}

func TestGoProvider(t *testing.T) {
	tt := T0
	lim := New(Options{Now: func() float64 { return tt }, Config: goCfg})
	if prov(lim.Compute(tt, ComputeOptions{}), "opencode-go") != nil {
		t.Fatal()
	}
	if !lim.IngestLive("opencode-go", goReadingOf(12, 30, 8, T0), T0) {
		t.Fatal()
	}
	tt = T0 + 60_000
	p := prov(lim.Compute(tt, ComputeOptions{}), "opencode-go")
	if p["label"] != "OpenCode Go" || p["source"] != "official" || p["plan"] != nil || p["value"] != nil || p["asOf"] != T0 {
		t.Fatal(p)
	}
	var got [][]any
	var resets []any
	for _, w := range p["windows"].([]any) {
		m := w.(map[string]any)
		got = append(got, []any{m["id"], m["label"], m["usedPct"], m["source"], m["estimated"]})
		resets = append(resets, m["resetsAt"])
		if m["ageMs"] != 60_000.0 {
			t.Fatal(m)
		}
		if _, ok := m["planning"].(map[string]any)["remainingPct"]; !ok {
			t.Fatal(m)
		}
	}
	jeq(t, got, [][]any{{"rolling", "5-hour", 12, "live", false}, {"weekly", "Weekly", 30, "live", false}, {"monthly", "Monthly", 8, "live", false}})
	jeq(t, resets, []any{T0 + 4*H, T0 + 2*D, T0 + 20*D})
	ws := p["windows"].([]any)
	if ws[0].(map[string]any)["windowMs"] != 5*H || ws[1].(map[string]any)["windowMs"] != 7*D {
		t.Fatal()
	}
	if m := ws[2].(map[string]any)["windowMs"].(float64); m < 28*D || m > 31*D {
		t.Fatal(m)
	}
	ok := false
	for _, x := range SummarizeLimits(lim.Compute(tt, ComputeOptions{})) {
		m := x.(map[string]any)
		if m["id"] == "opencode-go" && m["label"] == "OpenCode Go · Weekly" && m["usedPct"] == 30.0 {
			ok = true
		}
	}
	if !ok {
		t.Fatal()
	}
	if lim.IngestLive("opencode-go", map[string]any{"windows": map[string]any{"weekly": map[string]any{"pct": 1, "resetsAt": nil}}}, T0-1) ||
		lim.IngestLive("opencode-go", map[string]any{"windows": map[string]any{"weekly": map[string]any{"pct": 101, "resetsAt": nil}}}, T0+5) {
		t.Fatal()
	}
}

func TestGoRollover(t *testing.T) {
	tt := T0
	lim := New(Options{Now: func() float64 { return tt }, Config: goCfg})
	lim.IngestLive("opencode-go", goReadingOf(50, 60, 70, T0), T0)
	tt = T0 + 21*D
	ws := prov(lim.Compute(tt, ComputeOptions{}), "opencode-go")["windows"].([]any)
	for _, w := range ws {
		m := w.(map[string]any)
		if m["usedPct"] != 0.0 || m["estimated"] != true || m["source"] != "estimated" {
			t.Fatal(m)
		}
	}
	if ws[0].(map[string]any)["resetsAt"] != nil {
		t.Fatal()
	}
	if wr := ws[1].(map[string]any)["resetsAt"].(float64); wr != T0+2*D+3*7*D || wr <= tt {
		t.Fatal(wr)
	}
	m := time.UnixMilli(int64(T0 + 20*D)).UTC()
	if ws[2].(map[string]any)["resetsAt"] != float64(time.Date(m.Year(), m.Month()+1, m.Day(), m.Hour(), m.Minute(), 0, 0, time.UTC).UnixMilli()) {
		t.Fatal(ws[2])
	}
	tt = T0 + 5*H
	var got [][]any
	for _, w := range prov(lim.Compute(tt, ComputeOptions{}), "opencode-go")["windows"].([]any) {
		m := w.(map[string]any)
		got = append(got, []any{m["usedPct"], m["source"]})
	}
	jeq(t, got, [][]any{{0, "estimated"}, {60, "cached"}, {70, "cached"}})
}

func TestGoPresentLocalState(t *testing.T) {
	lim := New(Options{Now: func() float64 { return T0 }, Config: goCfg})
	p := prov(lim.Compute(T0, ComputeOptions{Present: func(id string) bool { return id == "opencode-go" }}), "opencode-go")
	if p["source"] != "none" || len(p["windows"].([]any)) != 0 || !strings.Contains(p["note"].(string), "OpenCode Go") {
		t.Fatal(p)
	}
	lim2 := New(Options{Now: func() float64 { return T0 }, Config: goCfg})
	lim2.AddUsage(Usage{Key: "u1", Ts: T0 - H, Harness: "omp", Provider: "opencode-go", APIEquivalentUsd: 0.5})
	lim2.AddUsage(Usage{Key: "u2", Ts: T0 - H, Harness: "omp", Provider: "anthropic", APIEquivalentUsd: 9})
	if prov(lim2.Compute(T0, ComputeOptions{}), "opencode-go")["source"] != "local" {
		t.Fatal()
	}
	lim2.IngestLive("opencode-go", goReadingOf(0, 3, 1, T0), T0)
	if w := prov(lim2.Compute(T0, ComputeOptions{}), "opencode-go")["windows"].([]any)[0].(map[string]any); w["localUsd"] != 0.5 {
		t.Fatal(w)
	}
	lim3 := New(Options{Now: func() float64 { return T0 + 60_000 }, Config: goCfg, State: lim2.ExportState()})
	if len(prov(lim3.Compute(T0+60_000, ComputeOptions{}), "opencode-go")["windows"].([]any)) != 3 {
		t.Fatal()
	}
	lim4 := New(Options{Now: func() float64 { return T0 }, Config: goCfg, State: map[string]any{"opencodeGo": map[string]any{"reading": map[string]any{"ts": T0, "windows": map[string]any{"weekly": map[string]any{"pct": 400}}}}}})
	if prov(lim4.Compute(T0, ComputeOptions{}), "opencode-go") != nil {
		t.Fatal()
	}
}

// ---------------------------------------------------------------- bug-hunt regressions

func TestC4CodexStalePace(t *testing.T) {
	T := 1.8e12
	M := 60e3
	cfg := &Config{Providers: map[string]any{"codex": map[string]any{}}, ProviderIDs: []string{"codex"}}
	mk := func(ts, p float64) event.Event {
		s := "plus"
		return event.Event{Ts: ts, Limits: &event.LimitsReading{Provider: "codex", PlanType: &s, Primary: &event.LimitWindow{UsedPct: p, WindowMinutes: 300, ResetsAt: ptr(T + 3*H)}}}
	}
	L := New(Options{Now: func() float64 { return T }, Config: cfg})
	L.Observe(mk(T-110*M, 10))
	L.Observe(mk(T-100*M, 40))
	L.MarkReady()
	if w := L.Compute(T, ComputeOptions{})["providers"].([]any)[0].(map[string]any)["windows"].([]any)[0].(map[string]any); w["projection"] != nil {
		t.Fatal(w)
	}
	L2 := New(Options{Now: func() float64 { return T }, Config: cfg})
	L2.Observe(mk(T-10*M, 10))
	L2.Observe(mk(T-5*M, 20))
	L2.MarkReady()
	w := L2.Compute(T, ComputeOptions{})["providers"].([]any)[0].(map[string]any)["windows"].([]any)[0].(map[string]any)
	pr, _ := w["projection"].(map[string]any)
	if pr == nil || !(pr["fullAt"].(float64) > T) {
		t.Fatal(w)
	}
}

var rT = float64(time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC).UnixMilli())
var claudeCfg = &Config{Providers: map[string]any{"claude": map[string]any{"usage": []any{map[string]any{"harness": "claude"}}}}, ProviderIDs: []string{"claude"}}

func first(l *Limits, at float64) map[string]any {
	return l.Compute(at, ComputeOptions{})["providers"].([]any)[0].(map[string]any)["windows"].([]any)[0].(map[string]any)
}

func TestR25_01FutureReading(t *testing.T) {
	state := map[string]any{"claude": map[string]any{"reading": map[string]any{"fetchedAtMs": rT + 2*D, "windows": map[string]any{"five_hour": map[string]any{"pct": 90, "resetsAt": rT + 3*H}}, "localShare": 1, "origin": "live"}}}
	l := New(Options{Now: func() float64 { return rT }, Config: claudeCfg, State: state})
	l.MarkReady()
	if !l.IngestLive("claude", map[string]any{"windows": map[string]any{"five_hour": map[string]any{"pct": 5, "resetsAt": rT + 4*H}}}, rT) {
		t.Fatal()
	}
	if first(l, rT)["usedPct"] != 5.0 {
		t.Fatal()
	}
	if l.IngestLive("claude", map[string]any{"windows": map[string]any{"five_hour": map[string]any{"pct": 70, "resetsAt": rT + 4*H}}}, rT+D) {
		t.Fatal()
	}
	if first(l, rT)["usedPct"] != 5.0 {
		t.Fatal()
	}
}

func TestR25_02NotFull(t *testing.T) {
	l := New(Options{Now: func() float64 { return rT }, Config: claudeCfg, State: map[string]any{"claude": map[string]any{"samples": map[string]any{"five_hour": []any{map[string]any{"at": rT - H, "usdPerPct": 1}}, "seven_day": []any{}}}}})
	l.MarkReady()
	l.IngestLive("claude", map[string]any{"windows": map[string]any{"five_hour": map[string]any{"pct": 99.96, "resetsAt": rT + 2*H}}}, rT)
	w := first(l, rT)
	if !(w["usedPct"].(float64) < 100) {
		t.Fatal(w)
	}
	if p, ok := w["projection"].(map[string]any); ok && p["fullAt"] == rT {
		t.Fatal(p)
	}
}

func TestR64_01CodexNotFull(t *testing.T) {
	now := float64(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC).UnixMilli())
	L := New(Options{Now: func() float64 { return now }, Config: &Config{Providers: map[string]any{"codex": map[string]any{"usage": []any{map[string]any{"harness": "codex"}}}}, ProviderIDs: []string{"codex"}}})
	L.Observe(event.Event{Ts: now - 1000, Limits: &event.LimitsReading{Provider: "codex", Primary: &event.LimitWindow{UsedPct: 99.96, WindowMinutes: 300, ResetsAt: ptr(now + 3600e3)}}})
	w := first(L, now)
	if !(w["usedPct"].(float64) < 100) {
		t.Fatal(w)
	}
}

func TestR86_01OnTheHour(t *testing.T) {
	t0 := math.Floor(float64(time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC).UnixMilli())/H) * H
	now := t0 + H
	l := New(Options{Now: func() float64 { return now }, Config: claudeCfg, DataSince: ptr(0)})
	l.AddUsage(Usage{Key: "a", Ts: t0, Harness: "claude", Provider: "anthropic", APIEquivalentUsd: 5})
	l.MarkReady()
	w := first(l, now)
	if w["localUsd"] != 5.0 || w["resetsAt"] != t0+5*H {
		t.Fatal(w)
	}
}

func TestR5_04OneSamplePerInstance(t *testing.T) {
	T0 := float64(time.Date(2026, 1, 7, 12, 0, 0, 0, time.UTC).UnixMilli())
	tt := T0 - 20*H
	L := New(Options{Now: func() float64 { return tt }, Config: claudeCfg, DataSince: ptr(T0 - 30*D)})
	for i := 0; i < 180; i++ {
		L.AddUsage(Usage{Key: fmt.Sprint("k", i), Ts: T0 - 30*H + float64(i)*600e3, Harness: "claude", Provider: "anthropic", APIEquivalentUsd: 1})
	}
	L.MarkReady()
	L.IngestLive("claude", map[string]any{"windows": map[string]any{"five_hour": map[string]any{"pct": 40, "resetsAt": T0 - 18*H}}}, tt)
	L.Compute(tt, ComputeOptions{})
	for i := 0; i < 24; i++ {
		tt = T0 + float64(i)*300e3
		L.IngestLive("claude", map[string]any{"windows": map[string]any{"five_hour": map[string]any{"pct": 20 + i, "resetsAt": T0 + 2*H}}}, tt)
		L.Compute(tt, ComputeOptions{})
	}
	xs := samplesOf(L, "five_hour")
	if len(xs) > 2 {
		t.Fatal(len(xs))
	}
	early := false
	for _, x := range xs {
		if x.(map[string]any)["at"].(float64) < T0 {
			early = true
		}
	}
	if !early {
		t.Fatal(xs)
	}
}

func TestR9_07AppendEqualsRebuild(t *testing.T) {
	T := float64(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC).UnixMilli())
	cfg := &Config{Providers: map[string]any{"claude": map[string]any{"usage": []any{map[string]any{"harness": "claude"}}}, "codex": map[string]any{"usage": []any{map[string]any{"harness": "codex"}}}}, ProviderIDs: []string{"claude", "codex"}}
	mk := func() *Limits {
		return New(Options{Now: func() float64 { return T }, Config: cfg, DataSince: ptr(T - 40*D)})
	}
	evs := make([]Usage, 60000)
	for i := range evs {
		h := "claude"
		if i%3 == 0 {
			h = "codex"
		}
		evs[i] = Usage{Key: fmt.Sprint("k", i), Ts: T - 30*D + float64(i)*40e3, Harness: h, Provider: "x", APIEquivalentUsd: float64(i%7) / 10}
	}
	a := mk()
	for _, e := range evs[:59000] {
		a.AddUsage(e)
	}
	a.MarkReady()
	a.Compute(T, ComputeOptions{})
	t0 := time.Now()
	for _, e := range evs[59000:] {
		a.AddUsage(e)
		a.Compute(T, ComputeOptions{})
	}
	per := float64(time.Since(t0).Milliseconds()) / 1000
	a.AddUsage(Usage{Key: "old", Ts: T - 5*D, Harness: "claude", Provider: "x", APIEquivalentUsd: 3})
	last := evs[59999]
	last.Harness, last.APIEquivalentUsd = "claude", 9
	a.AddUsage(last)
	b := mk()
	for _, e := range evs {
		if e.Key == "k59999" {
			e = last
		}
		b.AddUsage(e)
	}
	b.AddUsage(Usage{Key: "old", Ts: T - 5*D, Harness: "claude", Provider: "x", APIEquivalentUsd: 3})
	b.MarkReady()
	jeq(t, a.Compute(T, ComputeOptions{}), b.Compute(T, ComputeOptions{}))
	if per >= 5 {
		t.Fatal(per)
	}
}

func TestR10_06OldUsageNotAppended(t *testing.T) {
	T := float64(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC).UnixMilli())
	mk := func() *Limits {
		return New(Options{Now: func() float64 { return T }, Config: claudeCfg, DataSince: ptr(T - 60*D)})
	}
	a := mk()
	a.MarkReady()
	a.Compute(T, ComputeOptions{})
	old := Usage{Key: "o", Ts: T - 36*D, Harness: "claude", Provider: "anthropic", APIEquivalentUsd: 1}
	a.AddUsage(old)
	b := mk()
	b.AddUsage(old)
	b.MarkReady()
	jeq(t, a.Compute(T, ComputeOptions{}), b.Compute(T, ComputeOptions{}))
}

func TestHelpers(t *testing.T) {
	for in, want := range map[float64]string{300: "5-hour", 10080: "Weekly", 43200: "Monthly", 2880: "2-day", 120: "2-hour", 90: "90-minute"} {
		if windowLabel(in) != want {
			t.Fatal(in, windowLabel(in))
		}
	}
	for in, want := range map[float64]string{-1: "unknown time", 10_000: "1 min", 30 * MIN: "30 min", 3 * H: "3 h", 3 * D: "3 d"} {
		if ageText(in) != want {
			t.Fatal(in, ageText(in))
		}
	}
	jan31 := float64(time.Date(2026, 1, 31, 10, 0, 0, 0, time.UTC).UnixMilli())
	if addMonthsUtc(jan31, 1) != float64(time.Date(2026, 2, 28, 10, 0, 0, 0, time.UTC).UnixMilli()) {
		t.Fatal()
	}
	if addMonthsUtc(jan31, -1) != float64(time.Date(2025, 12, 31, 10, 0, 0, 0, time.UTC).UnixMilli()) {
		t.Fatal()
	}
}
