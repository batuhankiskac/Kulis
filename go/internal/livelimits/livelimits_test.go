package livelimits

import (
	"encoding/json"
	"math"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kulis/internal/credentials"
	"kulis/internal/jsx"
	"kulis/internal/limits"
	knet "kulis/internal/net"
)

const MIN = 60_000.0

var T0 = float64(time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC).UnixMilli())

// A sentinel token, built at run time.
var SENTINEL = strings.Join([]string{"SENT1NEL", "tok", "9a8b"}, "-")

func iso(ms float64) string {
	return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02T15:04:05.000Z")
}

func claudeBody(five, seven, resets float64) map[string]any {
	return map[string]any{
		"five_hour": map[string]any{"utilization": five, "resets_at": iso(resets)},
		"seven_day": map[string]any{"utilization": seven, "resets_at": iso(T0 + 3*86_400_000)},
	}
}

func defClaude() map[string]any { return claudeBody(37, 12, T0+2*3_600_000) }

func codexBody(used any) map[string]any {
	return map[string]any{
		"plan_type": "plus",
		"rate_limit": map[string]any{
			"primary_window":   map[string]any{"used_percent": used, "limit_window_seconds": 18_000.0, "reset_at": math.Floor((T0 + 3_600_000) / 1000)},
			"secondary_window": map[string]any{"used_percent": 9.0, "limit_window_seconds": 604_800.0, "reset_at": math.Floor((T0 + 86_400_000) / 1000)},
		},
	}
}

type fetchRec struct {
	url     string
	headers map[string]string
}

type reading struct {
	provider string
	reading  any
	at       float64
}

type rigT struct {
	ll       *LiveLimits
	mu       sync.Mutex
	t        float64
	fetches  []fetchRec
	readings []reading
	reads    map[string]int
	queue    []knet.Result
}

type rigOpts struct {
	enabled   map[string]bool
	claudeTok *credentials.Token
	codexTok  *credentials.Token
	noClaude  bool
	respond   func(url string) knet.Result
}

func rig(o rigOpts) *rigT {
	if o.enabled == nil {
		o.enabled = map[string]bool{"claude": true, "codex": true}
	}
	if o.claudeTok == nil && !o.noClaude {
		o.claudeTok = &credentials.Token{Token: SENTINEL, ExpiresAt: jsx.Ptr(T0 + 9e6)}
	}
	if o.codexTok == nil {
		o.codexTok = &credentials.Token{Token: SENTINEL, AccountID: "acct-1", ExpiresAt: jsx.Ptr(T0 + 9e6)}
	}
	r := &rigT{t: T0, reads: map[string]int{"claude": 0, "codex": 0}}
	r.ll = New(Options{
		Now: func() float64 { r.mu.Lock(); defer r.mu.Unlock(); return r.t },
		Fetch: func(u string, fo knet.Options) knet.Result {
			r.mu.Lock()
			r.fetches = append(r.fetches, fetchRec{u, fo.Headers})
			var q *knet.Result
			if len(r.queue) > 0 {
				q = &r.queue[0]
				r.queue = r.queue[1:]
			}
			r.mu.Unlock()
			if q != nil {
				return *q
			}
			if o.respond != nil {
				return o.respond(u)
			}
			if u == ClaudeUsageURL {
				return knet.Result{OK: true, Status: 200, JSON: defClaude()}
			}
			return knet.Result{OK: true, Status: 200, JSON: codexBody(41.0)}
		},
		ReadClaudeToken: func() *credentials.Token { r.mu.Lock(); r.reads["claude"]++; r.mu.Unlock(); return o.claudeTok },
		ReadCodexToken:  func() *credentials.Token { r.mu.Lock(); r.reads["codex"]++; r.mu.Unlock(); return o.codexTok },
		OnReading: func(p string, rd any, at float64) {
			r.mu.Lock()
			r.readings = append(r.readings, reading{p, rd, at})
			r.mu.Unlock()
		},
		Enabled: o.enabled,
	})
	return r
}

func (r *rigT) ofURL(u string) int {
	n := 0
	for _, f := range r.fetches {
		if f.url == u {
			n++
		}
	}
	return n
}

func (r *rigT) minutesUntilFetch(provider string) int {
	before := len(r.fetches)
	for m := 1; m <= 200; m++ {
		r.t += MIN
		r.ll.Poll(provider)
		if len(r.fetches) > before {
			return m
		}
	}
	return math.MaxInt
}

func st(r *rigT, p string) map[string]any { return r.ll.Status()[p].(map[string]any) }

func toJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func TestConstants(t *testing.T) {
	if MinIntervalMs != 300_000 || MaxBackoffMs != 3_600_000 {
		t.Fatal()
	}
	for _, u := range []string{ClaudeUsageURL, CodexUsageURL, OpencodeGoUsageURL} {
		p, _ := url.Parse(u)
		if p.Scheme != "https" || !slices.Contains(knet.Hosts, p.Hostname()) {
			t.Fatal(u)
		}
	}
}

func TestSuccessfulPoll(t *testing.T) {
	r := rig(rigOpts{})
	r.ll.Poll("claude")
	if len(r.fetches) != 1 || r.fetches[0].url != ClaudeUsageURL || len(r.readings) != 1 {
		t.Fatal(r.fetches)
	}
	rd := r.readings[0]
	if rd.provider != "claude" || rd.at != T0 || rd.reading.(*WindowsReading).Windows["five_hour"].Pct != 37 {
		t.Fatal(rd)
	}
	if r.fetches[0].headers["anthropic-beta"] != "oauth-2025-04-20" || r.fetches[0].headers["Authorization"] != "Bearer "+SENTINEL {
		t.Fatal("headers")
	}
	s := st(r, "claude")
	if s["state"] != "ok" || s["lastOkAt"] != T0 || s["failures"] != 0 {
		t.Fatal(s)
	}
}

func TestCodexPoll(t *testing.T) {
	r := rig(rigOpts{})
	r.ll.Poll("codex")
	h := r.fetches[0].headers
	if r.fetches[0].url != CodexUsageURL || h["ChatGPT-Account-Id"] != "acct-1" || !strings.Contains(h["Authorization"], SENTINEL) {
		t.Fatal(h)
	}
	rd := r.readings[0]
	if rd.provider != "codex" || rd.at != T0 {
		t.Fatal(rd)
	}
	if g := toJSON(rd.reading); !strings.Contains(g, `"primary":{"usedPct":41,`) {
		t.Fatal(g)
	}
	if strings.Contains(r.fetches[0].url, SENTINEL) {
		t.Fatal("token in url")
	}
}

func TestThrottle(t *testing.T) {
	r := rig(rigOpts{})
	r.ll.Poll("claude")
	for _, d := range []float64{0, 1000, MIN, 4 * MIN, 5*MIN - 1} {
		r.t = T0 + d
		r.ll.Poll("claude")
	}
	if len(r.fetches) != 1 {
		t.Fatal(len(r.fetches))
	}
	r.t = T0 + 5*MIN
	r.ll.Poll("claude")
	if len(r.fetches) != 2 {
		t.Fatal()
	}
	r.ll.Poll("codex")
	if r.ofURL(CodexUsageURL) != 1 {
		t.Fatal("providers throttle independently")
	}
}

func TestConcurrentPollsShareOne(t *testing.T) {
	gate := make(chan struct{})
	var started atomic.Int32
	r := rig(rigOpts{respond: func(string) knet.Result {
		started.Add(1)
		<-gate
		return knet.Result{OK: true, Status: 200, JSON: defClaude()}
	}})
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); r.ll.Poll("claude") }()
	}
	for started.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	close(gate)
	wg.Wait()
	if len(r.fetches) != 1 || len(r.readings) != 1 {
		t.Fatal(len(r.fetches), len(r.readings))
	}
}

func TestBackoff(t *testing.T) {
	for _, failure := range []knet.Result{
		{Kind: "http", Status: 401}, {Kind: "http", Status: 403}, {Kind: "http", Status: 429},
		{Kind: "http", Status: 503}, {Kind: "timeout"}, {Kind: "badjson"},
	} {
		r := rig(rigOpts{respond: func(string) knet.Result { return failure }})
		r.ll.Poll("claude")
		s := st(r, "claude")
		if s["state"] != "backoff" || s["failures"] != 1 || s["kind"] != failure.Kind {
			t.Fatal(s)
		}
		var delays []int
		for i := 0; i < 7; i++ {
			delays = append(delays, r.minutesUntilFetch("claude"))
		}
		if delays[0] < 5 {
			t.Fatal(delays)
		}
		for i := 1; i < len(delays); i++ {
			if delays[i] < delays[i-1] {
				t.Fatal(delays)
			}
		}
		if delays[len(delays)-1] <= delays[0] || delays[len(delays)-1] < 60 {
			t.Fatal(delays)
		}
		for _, d := range delays {
			if d > 61 {
				t.Fatal(delays)
			}
		}
		if st(r, "claude")["failures"] != 8 {
			t.Fatal(st(r, "claude"))
		}
	}
}

func TestRetryAfter(t *testing.T) {
	r := rig(rigOpts{respond: func(string) knet.Result {
		return knet.Result{Kind: "http", Status: 429, RetryAfterS: jsx.Ptr[float64](2 * 3600)}
	}})
	r.ll.Poll("claude")
	if d := r.minutesUntilFetch("claude"); d < 120 || d > 121 {
		t.Fatal(d)
	}
	r2 := rig(rigOpts{respond: func(string) knet.Result {
		return knet.Result{Kind: "http", Status: 429, RetryAfterS: jsx.Ptr[float64](1)}
	}})
	r2.ll.Poll("claude")
	if r2.minutesUntilFetch("claude") < 5 {
		t.Fatal("a tiny Retry-After never undercuts the throttle")
	}
}

func TestSuccessResets(t *testing.T) {
	r := rig(rigOpts{})
	r.queue = append(r.queue, knet.Result{Kind: "timeout"}, knet.Result{Kind: "timeout"})
	r.ll.Poll("claude")
	r.minutesUntilFetch("claude")
	if st(r, "claude")["failures"] != 2 {
		t.Fatal()
	}
	r.minutesUntilFetch("claude")
	s := st(r, "claude")
	if s["failures"] != 0 || s["state"] != "ok" || s["lastOkAt"] != r.t {
		t.Fatal(s)
	}
	if r.minutesUntilFetch("claude") != 5 {
		t.Fatal()
	}
}

func TestFailuresNoReading(t *testing.T) {
	r := rig(rigOpts{respond: func(string) knet.Result { return knet.Result{Kind: "network"} }})
	r.ll.Poll("claude")
	if len(r.readings) != 0 {
		t.Fatal()
	}
	r = rig(rigOpts{respond: func(string) knet.Result {
		return knet.Result{OK: true, Status: 200, JSON: map[string]any{"unexpected": true}}
	}})
	r.ll.Poll("claude")
	if len(r.readings) != 0 || st(r, "claude")["state"] != "backoff" || st(r, "claude")["kind"] != "badjson" {
		t.Fatal(st(r, "claude"))
	}
}

func TestNullToken(t *testing.T) {
	r := rig(rigOpts{noClaude: true})
	r.ll.Poll("claude")
	if len(r.fetches) != 0 || st(r, "claude")["state"] != "no-credentials" {
		t.Fatal()
	}
	r.t = T0 + 5*MIN - 1
	r.ll.Poll("claude")
	if r.reads["claude"] != 1 {
		t.Fatal("token reader is also throttled")
	}
	r.t = T0 + 5*MIN
	r.ll.Poll("claude")
	if r.reads["claude"] != 2 || len(r.fetches) != 0 {
		t.Fatal()
	}
	// an empty token is the same as none
	r2 := rig(rigOpts{claudeTok: &credentials.Token{}})
	r2.ll.Poll("claude")
	if len(r2.fetches) != 0 || st(r2, "claude")["state"] != "no-credentials" {
		t.Fatal()
	}
}

func TestDisabled(t *testing.T) {
	r := rig(rigOpts{enabled: map[string]bool{"claude": false, "codex": false}})
	r.ll.Poll("claude")
	r.ll.Poll("codex")
	r.ll.PollAll()
	if len(r.fetches) != 0 || r.reads["claude"] != 0 || r.reads["codex"] != 0 || len(r.readings) != 0 {
		t.Fatal()
	}
	if st(r, "claude")["state"] != "off" || st(r, "codex")["state"] != "off" {
		t.Fatal()
	}
	half := rig(rigOpts{enabled: map[string]bool{"claude": true}})
	half.ll.PollAll()
	if half.reads["codex"] != 0 || len(half.fetches) != 1 || st(half, "codex")["state"] != "off" {
		t.Fatal()
	}
}

func TestPollAllAndUnknown(t *testing.T) {
	r := rig(rigOpts{})
	r.ll.PollAll()
	if r.ofURL(ClaudeUsageURL) != 1 || r.ofURL(CodexUsageURL) != 1 {
		t.Fatal()
	}
	r.ll.Poll("nope")
	r.ll.Poll("")
	if len(r.fetches) != 2 {
		t.Fatal()
	}
}

func TestIdle(t *testing.T) {
	r := rig(rigOpts{})
	s := st(r, "claude")
	if s["state"] != "idle" || s["lastOkAt"] != nil || s["failures"] != 0 {
		t.Fatal(s)
	}
	if !reflect.DeepEqual(r.ll.Status()["opencode-go"], map[string]any{"state": "off", "lastOkAt": nil, "failures": 0}) {
		t.Fatal()
	}
}

func TestNeverPanics(t *testing.T) {
	boom := func() { panic("explode " + SENTINEL) }
	ll := New(Options{Now: func() float64 { return T0 },
		Fetch:           func(string, knet.Options) knet.Result { boom(); return knet.Result{} },
		ReadClaudeToken: func() *credentials.Token { boom(); return nil },
		ReadCodexToken:  func() *credentials.Token { boom(); return nil },
		OnReading:       func(string, any, float64) { boom() },
		Enabled:         map[string]bool{"claude": true, "codex": true}})
	ll.Poll("claude")
	ll.Poll("codex")
	ll.PollAll()
	if strings.Contains(toJSON(ll.Status()), SENTINEL) {
		t.Fatal()
	}
	ll2 := New(Options{Now: func() float64 { return T0 },
		Fetch:           func(string, knet.Options) knet.Result { return knet.Result{OK: true, Status: 200, JSON: defClaude()} },
		ReadClaudeToken: func() *credentials.Token { return &credentials.Token{Token: SENTINEL} },
		OnReading:       func(string, any, float64) { boom() },
		Enabled:         map[string]bool{"claude": true}})
	ll2.Poll("claude")
	if s := ll2.Status()["claude"].(map[string]any); s["state"] != "ok" || strings.Contains(toJSON(s), SENTINEL) {
		t.Fatal(s)
	}
	// a nil Fetch and nil readers do not panic either
	New(Options{Enabled: map[string]bool{"claude": true, "codex": true, "opencode-go": true}}).PollAll()
}

func TestSentinelNowhere(t *testing.T) {
	r := rig(rigOpts{})
	r.ll.Poll("claude")
	r.ll.Poll("codex")
	r.ll.PollAll()
	failing := rig(rigOpts{respond: func(string) knet.Result { return knet.Result{Kind: "http", Status: 401} }})
	failing.ll.Poll("claude")
	for _, s := range []any{r.ll.Status(), failing.ll.Status(), r.readings, failing.readings} {
		if strings.Contains(toJSON(s), SENTINEL) {
			t.Fatal(s)
		}
	}
	var all []string
	for _, rd := range r.readings {
		all = append(all, toJSON(rd.reading))
	}
	if strings.Contains(strings.Join(all, ""), SENTINEL) || strings.Contains(toJSON(r.ll.Status()), "acct-1") {
		t.Fatal()
	}
	tk := credentials.Token{Token: SENTINEL}
	if strings.Contains(toJSON(tk), SENTINEL) {
		t.Fatal("token json")
	}
}

func TestStatusShape(t *testing.T) {
	r := rig(rigOpts{respond: func(string) knet.Result { return knet.Result{Kind: "timeout"} }})
	r.ll.Poll("claude")
	for _, p := range Providers {
		for k := range st(r, p) {
			if !slices.Contains([]string{"state", "lastOkAt", "failures", "kind"}, k) {
				t.Fatal(k)
			}
		}
	}
}

// ---- parsers

func TestParseClaudeUsageMatchesAccount(t *testing.T) {
	body := claudeBody(45, 43, T0+2*3_600_000)
	live := ParseClaudeUsage(body)
	acct := limits.ParseClaudeAccount(map[string]any{"cachedUsageUtilization": map[string]any{"fetchedAtMs": T0, "utilization": body}})
	if acct == nil || acct.Reading == nil {
		t.Fatal(acct)
	}
	for k, w := range live.Windows {
		a := acct.Reading.Windows[k]
		if a.Pct != w.Pct || w.ResetsAt == nil || a.ResetsAt != *w.ResetsAt {
			t.Fatal(k, a, w)
		}
	}
	if len(live.Windows) != len(acct.Reading.Windows) {
		t.Fatal()
	}
	if g := toJSON(live); g != `{"windows":{"five_hour":{"pct":45,"resetsAt":`+toJSON(T0+2*3_600_000)+`},"seven_day":{"pct":43,"resetsAt":`+toJSON(T0+3*86_400_000)+`}}}` {
		t.Fatal(g)
	}
}

func TestParseClaudeUsageFilters(t *testing.T) {
	body := map[string]any{
		"five_hour":            map[string]any{"utilization": 150.0, "resets_at": iso(T0)},
		"seven_day":            map[string]any{"utilization": -1.0, "resets_at": iso(T0)},
		"seven_day_opus":       map[string]any{"utilization": 20.0, "resets_at": iso(T0 + 1000)},
		"seven_day_sonnet":     map[string]any{"utilization": "x", "resets_at": iso(T0)},
		"seven_day_oauth_apps": map[string]any{"utilization": math.NaN(), "resets_at": iso(T0)},
		"seven_day_cowork":     map[string]any{"utilization": math.Inf(1), "resets_at": iso(T0)},
		"Seven_day_x":          map[string]any{"utilization": 1.0},
	}
	p := ParseClaudeUsage(body)
	if !reflect.DeepEqual(p.Order, []string{"seven_day_opus"}) || p.Windows["seven_day_opus"].Pct != 20 || *p.Windows["seven_day_opus"].ResetsAt != T0+1000 {
		t.Fatal(p)
	}
	for _, v := range []float64{0, 100} {
		if ParseClaudeUsage(map[string]any{"five_hour": map[string]any{"utilization": v, "resets_at": iso(T0)}}).Windows["five_hour"].Pct != v {
			t.Fatal(v)
		}
	}
	for _, ra := range []any{"not a date", nil, 12345.0, map[string]any{}} {
		if ParseClaudeUsage(map[string]any{"five_hour": map[string]any{"utilization": 10.0, "resets_at": ra}}).Windows["five_hour"].ResetsAt != nil {
			t.Fatal(ra)
		}
	}
	for _, bad := range []any{nil, "x", 5.0, []any{}, map[string]any{}, map[string]any{"five_hour": nil}, map[string]any{"five_hour": map[string]any{"utilization": 999.0}}} {
		if ParseClaudeUsage(bad) != nil {
			t.Fatal(bad)
		}
	}
	p = ParseClaudeUsage(map[string]any{"five_hour": map[string]any{"utilization": 10.0, "resets_at": iso(T0), "secret": "SECRET-FIELD"}, "account": "SECRET-FIELD"})
	if strings.Contains(toJSON(p), "SECRET-FIELD") {
		t.Fatal()
	}
	// key order: five_hour, seven_day, then the rest by name
	p = ParseClaudeUsage(map[string]any{"seven_day_z": map[string]any{"utilization": 1.0}, "seven_day": map[string]any{"utilization": 1.0}, "five_hour": map[string]any{"utilization": 1.0}, "seven_day_a": map[string]any{"utilization": 1.0}})
	if !reflect.DeepEqual(p.Order, []string{"five_hour", "seven_day", "seven_day_a", "seven_day_z"}) {
		t.Fatal(p.Order)
	}
}

func lw(usedPct, mins, resets float64) string {
	return `{"usedPct":` + toJSON(usedPct) + `,"windowMinutes":` + toJSON(mins) + `,"resetsAt":` + toJSON(resets) + `}`
}

func TestParseCodexUsage(t *testing.T) {
	p := ParseCodexUsage(codexBody(41.0), nil)
	if p.Provider != "openai" || *p.PlanType != "plus" || toJSON(p.Primary) != lw(41, 300, T0+3_600_000) || toJSON(p.Secondary) != lw(9, 10080, T0+86_400_000) {
		t.Fatal(toJSON(p))
	}
	if g := toJSON(p); !strings.HasPrefix(g, `{"provider":"openai","planType":"plus","primary":`) {
		t.Fatal(g)
	}
	body := codexBody(150.0)
	body["rate_limit"].(map[string]any)["secondary_window"].(map[string]any)["reset_at"] = "garbage"
	p = ParseCodexUsage(body, nil)
	if p.Primary != nil || p.Secondary.UsedPct != 9 || p.Secondary.ResetsAt != nil {
		t.Fatal(toJSON(p))
	}
	for _, used := range []any{-1.0, math.NaN(), math.Inf(1), "x", nil} {
		if q := ParseCodexUsage(codexBody(used), nil); q != nil && q.Primary != nil {
			t.Fatal(used)
		}
	}
	if ParseCodexUsage(codexBody(0.0), nil).Primary.UsedPct != 0 || ParseCodexUsage(codexBody(100.0), nil).Primary.UsedPct != 100 {
		t.Fatal()
	}
	for _, bad := range []any{nil, "x", 5.0, []any{}, map[string]any{}} {
		if ParseCodexUsage(bad, nil) != nil {
			t.Fatal(bad)
		}
	}
	// plan type: odd values become null, case folds
	b := codexBody(1.0)
	b["plan_type"] = "Pro_Max"
	if *ParseCodexUsage(b, nil).PlanType != "pro_max" {
		t.Fatal()
	}
	b["plan_type"] = "has space"
	if ParseCodexUsage(b, nil).PlanType != nil {
		t.Fatal()
	}
}

// R55-01: an unparseable codex reset_at falls back to reset_after_seconds.
func TestR55_01ResetAfterFallback(t *testing.T) {
	at := 1_800_000_000_000.0
	for _, ra := range []any{0.0, "1780000000", "soon"} {
		r := ParseCodexUsage(map[string]any{"rate_limit": map[string]any{"primary_window": map[string]any{"used_percent": 40.0, "limit_window_seconds": 18000.0, "reset_at": ra, "reset_after_seconds": 600.0}}}, &at)
		if r == nil || r.Primary == nil || r.Primary.ResetsAt == nil || *r.Primary.ResetsAt != at+600_000 {
			t.Fatal(ra)
		}
	}
}

func TestParsersPure(t *testing.T) {
	a, b := defClaude(), codexBody(41.0)
	sa, sb := toJSON(a), toJSON(b)
	ParseClaudeUsage(a)
	ParseCodexUsage(b, nil)
	if toJSON(a) != sa || toJSON(b) != sb {
		t.Fatal()
	}
}

// ---- OpenCode Go

const HOUR = 3_600_000.0
const DAY = 86_400_000.0

var GT0 = float64(time.Date(2026, 12, 19, 15, 0, 0, 0, time.UTC).UnixMilli())

func goBody(rolling, weekly, monthly any) map[string]any {
	return map[string]any{"usage": map[string]any{
		"rolling": map[string]any{"status": "ok", "percent": rolling, "resetsAt": iso(GT0 + 4*HOUR)},
		"weekly":  map[string]any{"status": "ok", "percent": weekly, "resetsAt": iso(GT0 + 2*DAY)},
		"monthly": map[string]any{"status": "ok", "percent": monthly, "resetsAt": iso(GT0 + 20*DAY)},
	}}
}

func TestParseOpencodeGoUsage(t *testing.T) {
	r := ParseOpencodeGoUsage(goBody(0.0, 3.0, 1.0))
	if !reflect.DeepEqual(r.Order, []string{"rolling", "weekly", "monthly"}) {
		t.Fatal(r.Order)
	}
	if g := toJSON(r); g != `{"windows":{"rolling":{"pct":0,"resetsAt":`+toJSON(GT0+4*HOUR)+`},"weekly":{"pct":3,"resetsAt":`+toJSON(GT0+2*DAY)+`},"monthly":{"pct":1,"resetsAt":`+toJSON(GT0+20*DAY)+`}}}` {
		t.Fatal(g)
	}
	if ParseOpencodeGoUsage(goBody(140.0, -1.0, "5")) != nil {
		t.Fatal()
	}
	if !reflect.DeepEqual(ParseOpencodeGoUsage(goBody(101.0, 3.0, 1.0)).Order, []string{"weekly", "monthly"}) {
		t.Fatal()
	}
	if g := toJSON(ParseOpencodeGoUsage(map[string]any{"usage": map[string]any{"weekly": map[string]any{"percent": 7.0}}})); g != `{"windows":{"weekly":{"pct":7,"resetsAt":null}}}` {
		t.Fatal(g)
	}
	if !reflect.DeepEqual(ParseOpencodeGoUsage(map[string]any{"usage": map[string]any{"monthly": map[string]any{"percent": 2.0, "resetsAt": "x"}}}).Order, []string{"monthly"}) {
		t.Fatal()
	}
	for _, j := range []any{nil, 1.0, "x", []any{}, map[string]any{}, map[string]any{"usage": nil}, map[string]any{"usage": map[string]any{}},
		map[string]any{"usage": map[string]any{"rolling": nil, "other": map[string]any{"percent": 3.0}}}} {
		if ParseOpencodeGoUsage(j) != nil {
			t.Fatal(j)
		}
	}
}

func goRig(key *credentials.Token, respond func(string) knet.Result) (*LiveLimits, *float64, *[]fetchRec, *[]reading) {
	tm := GT0
	var fetches []fetchRec
	var readings []reading
	ll := New(Options{
		Now: func() float64 { return tm },
		Fetch: func(u string, o knet.Options) knet.Result {
			fetches = append(fetches, fetchRec{u, o.Headers})
			if respond != nil {
				return respond(u)
			}
			return knet.Result{OK: true, Status: 200, JSON: goBody(0.0, 3.0, 1.0)}
		},
		ReadOpencodeGoKey: func() *credentials.Token { return key },
		OnReading:         func(p string, r any, at float64) { readings = append(readings, reading{p, r, at}) },
		Enabled:           map[string]bool{"opencode-go": true},
	})
	return ll, &tm, &fetches, &readings
}

func TestGoPoller(t *testing.T) {
	gs := strings.Join([]string{"SENT1NEL", "go", "key", "4242"}, "-")
	ll, tm, fetches, readings := goRig(&credentials.Token{Token: gs}, nil)
	ll.PollAll()
	if len(*fetches) != 1 || (*fetches)[0].url != OpencodeGoUsageURL || !reflect.DeepEqual((*fetches)[0].headers, map[string]string{"Authorization": "Bearer " + gs}) {
		t.Fatal(*fetches)
	}
	rd := (*readings)[0]
	if rd.provider != "opencode-go" || rd.at != GT0 || !reflect.DeepEqual(rd.reading.(*WindowsReading).Order, []string{"rolling", "weekly", "monthly"}) {
		t.Fatal(rd)
	}
	if !reflect.DeepEqual(ll.Status()["opencode-go"], map[string]any{"state": "ok", "lastOkAt": GT0, "failures": 0}) || ll.Status()["claude"].(map[string]any)["state"] != "off" {
		t.Fatal(ll.Status())
	}
	if strings.Contains(toJSON(ll.Status()), gs) || strings.Contains(toJSON(rd.reading), gs) {
		t.Fatal()
	}
	*tm += MinIntervalMs - 1
	ll.PollAll()
	if len(*fetches) != 1 {
		t.Fatal()
	}
	*tm += 1
	ll.PollAll()
	if len(*fetches) != 2 {
		t.Fatal()
	}

	none, _, nf, _ := goRig(nil, nil)
	none.PollAll()
	if len(*nf) != 0 || none.Status()["opencode-go"].(map[string]any)["state"] != "no-credentials" {
		t.Fatal()
	}
	bad, btm, bf, br := goRig(&credentials.Token{Token: gs}, func(string) knet.Result { return knet.Result{Kind: "http", Status: 401} })
	bad.PollAll()
	if !reflect.DeepEqual(bad.Status()["opencode-go"], map[string]any{"state": "backoff", "lastOkAt": nil, "failures": 1, "kind": "http"}) || len(*br) != 0 {
		t.Fatal(bad.Status())
	}
	*btm += MinIntervalMs
	bad.PollAll()
	if len(*bf) != 1 {
		t.Fatal("backoff doubles the wait after a failure")
	}
	junk, _, _, _ := goRig(&credentials.Token{Token: gs}, func(string) knet.Result {
		return knet.Result{OK: true, Status: 200, JSON: map[string]any{"usage": map[string]any{"rolling": map[string]any{"percent": 900.0}}}}
	})
	junk.PollAll()
	if junk.Status()["opencode-go"].(map[string]any)["kind"] != "badjson" {
		t.Fatal()
	}
	// disabled: the key reader is never called
	reads := 0
	off := New(Options{Fetch: func(string, knet.Options) knet.Result { panic("no") }, ReadOpencodeGoKey: func() *credentials.Token { reads++; return &credentials.Token{Token: gs} }, Enabled: map[string]bool{"claude": true}})
	off.PollAll()
	if reads != 0 || off.Status()["opencode-go"].(map[string]any)["state"] != "off" {
		t.Fatal()
	}
}

// Readings feed limits.IngestLive as-is.
func TestReadingsFeedLimits(t *testing.T) {
	lim := limits.New(limits.Options{Now: func() float64 { return GT0 }})
	if !lim.IngestLive("opencode-go", ParseOpencodeGoUsage(goBody(12.0, 30.0, 8.0)), GT0) {
		t.Fatal("go")
	}
	if !lim.IngestLive("claude", ParseClaudeUsage(claudeBody(10, 20, GT0+HOUR)), GT0) {
		t.Fatal("claude")
	}
	if !lim.IngestLive("codex", ParseCodexUsage(codexBody(41.0), jsx.Ptr(GT0)), GT0) {
		t.Fatal("codex")
	}
}

// R12-07 (live-limits part) and R13-10: a clock stepped back (weeks, or less than a day) does not freeze polling.
func TestClockStepBack(t *testing.T) {
	for _, step := range []float64{30 * DAY, 20 * HOUR} {
		tm := 1_800_000_000_000.0 + step
		calls := 0
		ll := New(Options{Now: func() float64 { return tm }, Enabled: map[string]bool{"claude": true},
			ReadClaudeToken: func() *credentials.Token { return &credentials.Token{Token: "x"} },
			Fetch: func(string, knet.Options) knet.Result {
				calls++
				return knet.Result{OK: true, JSON: map[string]any{"five_hour": map[string]any{"utilization": 10.0, "resets_at": iso(tm + HOUR)}}}
			}})
		ll.Poll("claude")
		tm -= step
		for m := 0; m < 10; m++ {
			tm += 60000
			ll.Poll("claude")
		}
		if calls < 2 {
			t.Fatal(step, calls)
		}
	}
}

func TestJsDateParse(t *testing.T) {
	if jsDateParse("2026-01-20T12:00:00.000Z") != T0 || jsDateParse("2026-01-20T13:00:00+01:00") != T0 || jsDateParse("2026-01-20") != float64(time.Date(2026, 1, 20, 0, 0, 0, 0, time.UTC).UnixMilli()) {
		t.Fatal()
	}
	for _, s := range []string{"", "x", "1780000000", "soon"} {
		if !math.IsNaN(jsDateParse(s)) {
			t.Fatal(s)
		}
	}
}
