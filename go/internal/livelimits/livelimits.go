// Package livelimits is the port of src/core/live-limits.js: it polls the providers' own plan-usage endpoints
// with the user's EXISTING login and hands the parsed readings to the limits engine (limits.IngestLive) as
// official readings.
//
// Endpoints and the response shapes the parsers accept are documented in the Node module.
//
// Invariants (as in Node):
//   - Credentials are read ONLY inside a due poll (injected readers) and the Authorization header is built ONLY
//     here. The token never reaches OnReading, Status(), a log, an error or any payload. A nil token is a silent
//     skip: no fetch, retry no sooner than MinIntervalMs.
//   - Throttle: at most one request per provider per MinIntervalMs. Failures back off to
//     now + min(MinIntervalMs * 2^failures, MaxBackoffMs), never earlier than Retry-After. A success resets
//     failures. Concurrent Poll calls for one provider share one in-flight exchange.
//   - Poll/PollAll never panic. Disabled providers never call the token readers or Fetch.
//   - Readings are validated (finite, 0..100) before they can reach the estimator calibration.
//   - No timers here: the app owns one ticker and calls PollAll.
package livelimits

import (
	"encoding/json"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"kulis/internal/credentials"
	"kulis/internal/event"
	knet "kulis/internal/net"
)

const (
	MinIntervalMs      = 300_000.0
	MaxBackoffMs       = 3_600_000.0
	ClaudeUsageURL     = "https://api.anthropic.com/api/oauth/usage"
	CodexUsageURL      = "https://chatgpt.com/backend-api/wham/usage"
	OpencodeGoUsageURL = "https://opencode.ai/inference/go/v1/usage"
)

// Providers in poll order.
var Providers = []string{"claude", "codex", "opencode-go"}

// OpencodeGoWindows are the OpenCode Go window keys in display order.
var OpencodeGoWindows = []string{"rolling", "weekly", "monthly"}

// ---------------------------------------------------------------- parsers

func numOf(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, !math.IsNaN(n) && !math.IsInf(n, 0)
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	}
	return 0, false
}

// pctOf returns a percentage 0..100 (no clamping: an out-of-range value means the payload was misread).
func pctOf(v any) (float64, bool) {
	n, ok := numOf(v)
	return n, ok && n >= 0 && n <= 100
}

func ptr(f float64) *float64 { return &f }

// jsDateParse approximates Date.parse for the ISO forms the endpoints send (date-time with a zone is absolute,
// a date-time without a zone is local time, a bare date is UTC) plus RFC 1123. NaN when unparseable.
func jsDateParse(s string) float64 {
	s = strings.TrimSpace(s)
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999Z0700", "2006-01-02T15:04Z07:00", "2006-01-02", "2006-01", time.RFC1123, time.RFC1123Z} {
		if t, err := time.Parse(layout, s); err == nil {
			return float64(t.UnixMilli())
		}
	}
	for _, layout := range []string{"2006-01-02T15:04:05.999999999", "2006-01-02T15:04"} {
		if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
			return float64(t.UnixMilli())
		}
	}
	return math.NaN()
}

// resetMs is epoch ms from an ISO string / ms / seconds, or nil.
func resetMs(v any) *float64 {
	if s, ok := v.(string); ok && s != "" {
		t := jsDateParse(s)
		if math.IsNaN(t) {
			return nil
		}
		return ptr(t)
	}
	if n, ok := numOf(v); ok && n > 0 {
		if n < 1e11 {
			return ptr(math.Floor(float64(n*1000) + 0.5))
		}
		return ptr(math.Floor(n + 0.5))
	}
	return nil
}

func stringOrNil(v any) any {
	if s, ok := v.(string); ok {
		return s
	}
	return nil
}

// Window is one {pct, resetsAt} window of a Claude or OpenCode Go reading.
type Window struct {
	Pct      float64  `json:"pct"`
	ResetsAt *float64 `json:"resetsAt"`
}

// WindowsReading is {windows:{...}}; Order keeps the JS key order for MarshalJSON.
type WindowsReading struct {
	Windows map[string]Window
	Order   []string
}

// MarshalJSON writes {"windows":{...}} with the windows in Order.
func (r WindowsReading) MarshalJSON() ([]byte, error) {
	var b strings.Builder
	b.WriteString(`{"windows":{`)
	for i, k := range r.Order {
		if i > 0 {
			b.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		wb, err := json.Marshal(r.Windows[k])
		if err != nil {
			return nil, err
		}
		b.Write(kb)
		b.WriteByte(':')
		b.Write(wb)
	}
	b.WriteString("}}")
	return []byte(b.String()), nil
}

// Map is the generic JSON view (what limits.IngestLive accepts).
func (r WindowsReading) Map() map[string]any {
	ws := map[string]any{}
	for k, w := range r.Windows {
		var ra any
		if w.ResetsAt != nil {
			ra = *w.ResetsAt
		}
		ws[k] = map[string]any{"pct": w.Pct, "resetsAt": ra}
	}
	return map[string]any{"windows": ws}
}

var claudeKeyRe = regexp.MustCompile(`^seven_day(_[a-z0-9]+)*$`)

func claudeKeyRank(k string) int {
	switch k {
	case "five_hour":
		return 0
	case "seven_day":
		return 1
	}
	return 2
}

// ParseClaudeUsage turns the Claude /api/oauth/usage body into {windows:{five_hour?, seven_day?,
// seven_day_*?: {pct, resetsAt}}} or nil. Same per-window shape as limits.ParseClaudeAccount windows. A Go map
// carries no key order, so windows are ordered five_hour, seven_day, then the other seven_day_* by name. Pure.
func ParseClaudeUsage(j any) (out *WindowsReading) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	r := &WindowsReading{Windows: map[string]Window{}}
	for key, v := range m {
		if key != "five_hour" && !claudeKeyRe.MatchString(key) {
			continue
		}
		w, ok := v.(map[string]any)
		if !ok {
			continue
		}
		pct, ok := pctOf(w["utilization"])
		if !ok {
			continue
		}
		r.Windows[key] = Window{Pct: pct, ResetsAt: resetMs(stringOrNil(w["resets_at"]))}
		r.Order = append(r.Order, key)
	}
	if len(r.Order) == 0 {
		return nil
	}
	sort.Slice(r.Order, func(a, b int) bool {
		ra, rb := claudeKeyRank(r.Order[a]), claudeKeyRank(r.Order[b])
		if ra != rb {
			return ra < rb
		}
		return r.Order[a] < r.Order[b]
	})
	return r
}

func codexWindow(v any, atMs *float64) *event.LimitWindow {
	w, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	used, ok := pctOf(w["used_percent"])
	secs, okS := numOf(w["limit_window_seconds"])
	if !ok || !okS || secs <= 0 {
		return nil
	}
	var resetsAt *float64
	if ra, present := w["reset_at"]; present && ra != nil {
		resetsAt = resetMs(ra)
	}
	// An unparseable reset_at (0, a numeric string) falls back to reset_after_seconds: a null reset never rolls over.
	if after, ok := numOf(w["reset_after_seconds"]); resetsAt == nil && atMs != nil && ok && after >= 0 {
		resetsAt = ptr(math.Floor(*atMs + float64(after*1000) + 0.5))
	}
	return &event.LimitWindow{UsedPct: used, WindowMinutes: math.Max(1, math.Floor(secs/60+0.5)), ResetsAt: resetsAt}
}

var planRe = regexp.MustCompile(`(?i)^[a-z0-9_-]{1,24}$`)

// ParseCodexUsage turns the Codex wham/usage body into {provider:'openai', planType, primary, secondary} or nil
// when neither window is usable. atMs (optional, nil = absent) only anchors reset_after_seconds. Pure.
func ParseCodexUsage(j any, atMs *float64) (out *event.LimitsReading) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	rl, ok := m["rate_limit"].(map[string]any)
	if !ok {
		return nil
	}
	if atMs != nil && (math.IsNaN(*atMs) || math.IsInf(*atMs, 0)) {
		atMs = nil
	}
	primary := codexWindow(rl["primary_window"], atMs)
	secondary := codexWindow(rl["secondary_window"], atMs)
	if primary == nil && secondary == nil {
		return nil
	}
	var plan *string
	if s, ok := m["plan_type"].(string); ok && planRe.MatchString(s) {
		l := strings.ToLower(s)
		plan = &l
	}
	return &event.LimitsReading{Provider: "openai", PlanType: plan, Primary: primary, Secondary: secondary}
}

// ParseOpencodeGoUsage turns the OpenCode Go usage body into {windows:{rolling?, weekly?, monthly?: {pct,
// resetsAt}}} or nil when no window is usable. Pure.
func ParseOpencodeGoUsage(j any) (out *WindowsReading) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	u, ok := m["usage"].(map[string]any)
	if !ok {
		return nil
	}
	r := &WindowsReading{Windows: map[string]Window{}}
	for _, key := range OpencodeGoWindows {
		w, ok := u[key].(map[string]any)
		if !ok {
			continue
		}
		pct, ok := pctOf(w["percent"])
		if !ok {
			continue
		}
		r.Windows[key] = Window{Pct: pct, ResetsAt: resetMs(stringOrNil(w["resetsAt"]))}
		r.Order = append(r.Order, key)
	}
	if len(r.Order) == 0 {
		return nil
	}
	return r
}

// ---------------------------------------------------------------- poller

// TokenReader reads a credential; nil = none (missing, expired, unreadable).
type TokenReader func() *credentials.Token

// Options configures New. Fetch is normally (*net.Client).Fetch.
type Options struct {
	Now               func() float64
	Fetch             knet.Fetch
	ReadClaudeToken   TokenReader
	ReadCodexToken    TokenReader
	ReadOpencodeGoKey TokenReader
	// OnReading receives a *WindowsReading (claude, opencode-go) or an *event.LimitsReading (codex); both are
	// accepted as-is by limits.IngestLive.
	OnReading func(provider string, reading any, atMs float64)
	Enabled   map[string]bool
}

type provState struct {
	nextAt   float64
	setAt    float64
	hasSetAt bool
	failures int
	inflight chan struct{}
	state    string
	lastOkAt *float64
	kind     string
}

// LiveLimits is the poller (createLiveLimits).
type LiveLimits struct {
	o  Options
	mu sync.Mutex
	on map[string]bool
	st map[string]*provState
}

// New is createLiveLimits.
func New(o Options) *LiveLimits {
	if o.Now == nil {
		o.Now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	l := &LiveLimits{o: o, on: map[string]bool{}, st: map[string]*provState{}}
	for _, p := range Providers {
		l.on[p] = o.Enabled[p]
		s := &provState{state: "off"}
		if l.on[p] {
			s.state = "idle"
		}
		l.st[p] = s
	}
	return l
}

func (l *LiveLimits) now() (t float64) {
	defer func() {
		if recover() != nil {
			t = math.NaN()
		}
	}()
	return l.o.Now()
}

func backoffMs(failures int) float64 {
	return math.Min(float64(MinIntervalMs*math.Pow(2, float64(min(failures, 10)))), MaxBackoffMs)
}

func (l *LiveLimits) readCred(provider string) (c *credentials.Token) {
	defer func() {
		if recover() != nil {
			c = nil
		}
	}()
	var r TokenReader
	switch provider {
	case "claude":
		r = l.o.ReadClaudeToken
	case "codex":
		r = l.o.ReadCodexToken
	default:
		r = l.o.ReadOpencodeGoKey
	}
	if r == nil {
		return nil
	}
	return r()
}

func (l *LiveLimits) fetch(url string, headers map[string]string) (res knet.Result) {
	defer func() {
		if recover() != nil {
			res = knet.Result{Kind: "network"}
		}
	}()
	if l.o.Fetch == nil {
		return knet.Result{Kind: "network"}
	}
	return l.o.Fetch(url, knet.Options{Headers: headers})
}

func (l *LiveLimits) deliver(provider string, reading any, at float64) {
	defer func() { _ = recover() }() // a consumer bug must not break polling
	if l.o.OnReading != nil {
		l.o.OnReading(provider, reading, at)
	}
}

// set updates a provider's state under the lock.
func (l *LiveLimits) set(s *provState, f func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	f()
	s.setAt, s.hasSetAt = l.now(), true
}

func (l *LiveLimits) run(provider string) {
	s := l.st[provider]
	t0 := l.now()
	cred := l.readCred(provider)
	if cred == nil || cred.Token == "" {
		l.set(s, func() {
			s.nextAt = t0 + MinIntervalMs
			s.state = "no-credentials"
			s.kind = ""
		})
		return
	}
	// The only place a credential becomes a header. `headers` is not retained or passed anywhere else.
	headers := map[string]string{"Authorization": "Bearer " + cred.Token}
	var url string
	switch provider {
	case "claude":
		url = ClaudeUsageURL
		headers["anthropic-beta"] = "oauth-2025-04-20"
	case "codex":
		url = CodexUsageURL
		if cred.AccountID != "" {
			headers["ChatGPT-Account-Id"] = cred.AccountID
		}
	default:
		url = OpencodeGoUsageURL
	}
	cred = nil

	res := l.fetch(url, headers)
	headers = nil
	t1 := l.now()
	var kind string
	var retryAfterS float64
	if res.OK {
		var reading any
		switch provider {
		case "claude":
			if r := ParseClaudeUsage(res.JSON); r != nil {
				reading = r
			}
		case "codex":
			if r := ParseCodexUsage(res.JSON, ptr(t1)); r != nil {
				reading = r
			}
		default:
			if r := ParseOpencodeGoUsage(res.JSON); r != nil {
				reading = r
			}
		}
		if reading != nil {
			l.deliver(provider, reading, t1)
			l.set(s, func() {
				s.failures = 0
				s.nextAt = t1 + MinIntervalMs
				s.state = "ok"
				s.lastOkAt = ptr(t1)
				s.kind = ""
			})
			return
		}
		kind = "badjson"
	} else {
		kind = res.Kind
		if kind == "" {
			kind = "network"
		}
		if res.RetryAfterS != nil && *res.RetryAfterS > 0 && !math.IsInf(*res.RetryAfterS, 0) {
			retryAfterS = *res.RetryAfterS
		}
	}
	l.set(s, func() {
		s.failures++
		s.nextAt = t1 + math.Max(backoffMs(s.failures), float64(retryAfterS*1000))
		s.state = "backoff"
		s.kind = kind
	})
}

// Poll polls one provider when it is due. It blocks until the exchange (its own or one already in flight for
// the provider) finishes. Unknown or disabled providers return at once. Never panics.
func (l *LiveLimits) Poll(provider string) {
	l.mu.Lock()
	s := l.st[provider]
	if s == nil || !l.on[provider] {
		l.mu.Unlock()
		return
	}
	if s.inflight != nil {
		ch := s.inflight
		l.mu.Unlock()
		<-ch
		return
	}
	now := l.now()
	// A deadline further ahead than any interval this module sets (1 h backoff, Retry-After capped at a day) was
	// set while the clock ran ahead and has since stepped back: it is due now. A deadline set later than now
	// means the clock stepped back (by any amount): due now too.
	wait := s.nextAt - now
	if wait > 0 && wait <= math.Max(MaxBackoffMs, 86_400_000) && !(s.hasSetAt && s.setAt > now) {
		l.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	s.inflight = ch
	l.mu.Unlock()
	defer func() {
		if recover() != nil {
			l.set(s, func() {
				s.failures++
				s.nextAt = l.now() + backoffMs(s.failures)
				s.state = "backoff"
				s.kind = "network"
			})
		}
		l.mu.Lock()
		s.inflight = nil
		l.mu.Unlock()
		close(ch)
	}()
	l.run(provider)
}

// PollAll polls every provider concurrently and waits for all of them.
func (l *LiveLimits) PollAll() {
	var wg sync.WaitGroup
	for _, p := range Providers {
		wg.Add(1)
		go func(p string) {
			defer wg.Done()
			l.Poll(p)
		}(p)
	}
	wg.Wait()
}

// Status is the secret-free snapshot for the health view: {provider: {state, lastOkAt, failures, kind?}}.
func (l *LiveLimits) Status() map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := map[string]any{}
	for _, p := range Providers {
		s := l.st[p]
		var last any
		if s.lastOkAt != nil {
			last = *s.lastOkAt
		}
		e := map[string]any{"state": s.state, "lastOkAt": last, "failures": s.failures}
		if s.kind != "" {
			e["kind"] = s.kind
		}
		out[p] = e
	}
	return out
}
