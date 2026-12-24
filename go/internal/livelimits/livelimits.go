// Package livelimits: it polls the providers' own plan-usage endpoints
// with the user's EXISTING login and hands the parsed readings to the limits engine (limits.IngestLive) as
// official readings.
//
// Endpoints and the response shapes the parsers accept are documented next to each parser below.
//
// Invariants:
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
	"cmp"
	"math"
	"regexp"
	"slices"
	"strings"
	"sync"

	"kulis/internal/credentials"
	"kulis/internal/event"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
	"kulis/internal/retry"
	"kulis/internal/safe"
)

const (
	MinIntervalMs      = 300_000.0
	MaxBackoffMs       = 3_600_000.0
	ClaudeUsageURL     = "https://api.anthropic.com/api/oauth/usage"
	CodexUsageURL      = "https://chatgpt.com/backend-api/wham/usage"
	OpencodeGoUsageURL = "https://opencode.ai/inference/go/v1/usage"
)

// source is one provider: where its plan usage is read and how.
type source struct {
	id, url string
	// headers adds what the endpoint needs besides the Authorization header; nil = nothing.
	headers func(c *credentials.Token, h map[string]string)
	// parse returns the zero reading when the body holds no usable window.
	parse func(body any, atMs float64) event.LiveReading
}

// sources are the providers in poll order.
var sources = []source{
	{
		id: "claude", url: ClaudeUsageURL,
		headers: func(_ *credentials.Token, h map[string]string) { h["anthropic-beta"] = "oauth-2025-04-20" },
		parse:   func(j any, _ float64) event.LiveReading { return event.LiveReading{Windows: ParseClaudeUsage(j)} },
	},
	{
		id: "codex", url: CodexUsageURL,
		headers: func(c *credentials.Token, h map[string]string) {
			if c.AccountID != "" {
				h["ChatGPT-Account-Id"] = c.AccountID
			}
		},
		parse: func(j any, at float64) event.LiveReading { return event.LiveReading{Codex: ParseCodexUsage(j, &at)} },
	},
	{
		id: "opencode-go", url: OpencodeGoUsageURL,
		parse: func(j any, _ float64) event.LiveReading { return event.LiveReading{Windows: ParseOpencodeGoUsage(j)} },
	},
}

// ---------------------------------------------------------------- parsers

// pctOf returns a percentage 0..100 (no clamping: an out-of-range value means the payload was misread).
func pctOf(v any) (float64, bool) {
	n, ok := jsx.Finite(v)
	return n, ok && n >= 0 && n <= 100
}

// resetMs is epoch ms from an ISO string / ms / seconds, or nil.
func resetMs(v any) *float64 {
	if s, ok := v.(string); ok && s != "" {
		t := safe.ParseDate(strings.TrimSpace(s))
		if math.IsNaN(t) {
			return nil
		}
		return jsx.Ptr(t)
	}
	if n, ok := jsx.Finite(v); ok && n > 0 {
		if n < 1e11 {
			return jsx.Ptr(jsx.Round(float64(n * 1000)))
		}
		return jsx.Ptr(jsx.Round(n))
	}
	return nil
}

func stringOrNil(v any) any {
	if s, ok := v.(string); ok {
		return s
	}
	return nil
}

var claudeKeyRe = regexp.MustCompile(`^seven_day(_[a-z0-9]+)*$`)

// ParseClaudeUsage turns the Claude /api/oauth/usage body into its windows five_hour, seven_day and
// seven_day_*, or nil when none is usable. Pure.
func ParseClaudeUsage(j any) (out map[string]event.PlanWindow) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	ws := map[string]event.PlanWindow{}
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
		ws[key] = event.PlanWindow{Pct: pct, ResetsAt: resetMs(stringOrNil(w["resets_at"]))}
	}
	if len(ws) == 0 {
		return nil
	}
	return ws
}

func codexWindow(v any, atMs *float64) *event.LimitWindow {
	w, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	used, ok := pctOf(w["used_percent"])
	secs, okS := jsx.Finite(w["limit_window_seconds"])
	if !ok || !okS || secs <= 0 {
		return nil
	}
	var resetsAt *float64
	if ra, present := w["reset_at"]; present && ra != nil {
		resetsAt = resetMs(ra)
	}
	// An unparseable reset_at (0, a numeric string) falls back to reset_after_seconds: a null reset never rolls over.
	if after, ok := jsx.Finite(w["reset_after_seconds"]); resetsAt == nil && atMs != nil && ok && after >= 0 {
		resetsAt = jsx.Ptr(jsx.Round(*atMs + float64(after*1000)))
	}
	return &event.LimitWindow{UsedPct: used, WindowMinutes: math.Max(1, jsx.Round(secs/60)), ResetsAt: resetsAt}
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

// ParseOpencodeGoUsage turns the OpenCode Go usage body into its windows rolling, weekly and monthly, or
// nil when none is usable. Pure.
func ParseOpencodeGoUsage(j any) (out map[string]event.PlanWindow) {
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
	ws := map[string]event.PlanWindow{}
	for _, key := range []string{"rolling", "weekly", "monthly"} {
		w, ok := u[key].(map[string]any)
		if !ok {
			continue
		}
		pct, ok := pctOf(w["percent"])
		if !ok {
			continue
		}
		ws[key] = event.PlanWindow{Pct: pct, ResetsAt: resetMs(stringOrNil(w["resetsAt"]))}
	}
	if len(ws) == 0 {
		return nil
	}
	return ws
}

// ---------------------------------------------------------------- poller

// TokenReader reads a credential; nil = none (missing, expired, unreadable).
type TokenReader func() *credentials.Token

// Options configures New. Fetch is normally (*net.Client).Fetch.
type Options struct {
	Now   func() float64
	Fetch knet.Fetch
	// Tokens holds the credential reader of every provider to poll (claude, codex, opencode-go). One without an entry
	// is off.
	Tokens    map[string]TokenReader
	OnReading func(provider string, reading event.LiveReading, atMs float64)
}

type provState struct {
	sched    retry.Schedule
	inflight chan struct{}
	state    string
	lastOkAt *float64
	kind     string
}

// LiveLimits is the poller (createLiveLimits).
type LiveLimits struct {
	o  Options
	mu sync.Mutex
	st map[string]*provState
}

// New is createLiveLimits.
func New(o Options) *LiveLimits {
	if o.Now == nil {
		o.Now = jsx.NowMs
	}
	l := &LiveLimits{o: o, st: map[string]*provState{}}
	for _, src := range sources {
		s := &provState{state: "off"}
		if _, on := o.Tokens[src.id]; on {
			s.state = "idle"
		}
		l.st[src.id] = s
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

func (l *LiveLimits) readCred(provider string) (c *credentials.Token) {
	defer func() {
		if recover() != nil {
			c = nil
		}
	}()
	if r := l.o.Tokens[provider]; r != nil {
		return r()
	}
	return nil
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

func (l *LiveLimits) deliver(provider string, reading event.LiveReading, at float64) {
	defer func() { _ = recover() }() // a consumer bug must not break polling
	if l.o.OnReading != nil {
		l.o.OnReading(provider, reading, at)
	}
}

// set updates a provider's state under the lock.
func (l *LiveLimits) set(f func()) {
	l.mu.Lock()
	defer l.mu.Unlock()
	f()
}

// failed notes a failure at t: the wait doubles from twice the poll interval, never shorter than Retry-After.
func (l *LiveLimits) failed(s *provState, t float64, kind string, retryAfterS *float64) {
	l.set(func() {
		s.sched.Fail(t, 2*MinIntervalMs, MaxBackoffMs, retryAfterS)
		s.state = "backoff"
		s.kind = kind
	})
}

func (l *LiveLimits) run(src source, s *provState) {
	t0 := l.now()
	cred := l.readCred(src.id)
	if cred == nil || cred.Token == "" {
		l.set(func() {
			s.sched.Wait(t0, MinIntervalMs)
			s.state = "no-credentials"
			s.kind = ""
		})
		return
	}
	// The only place a credential becomes a header. `headers` is not retained or passed anywhere else.
	headers := map[string]string{"Authorization": "Bearer " + cred.Token}
	if src.headers != nil {
		src.headers(cred, headers)
	}
	cred = nil

	res := l.fetch(src.url, headers)
	headers = nil
	t1 := l.now()
	if !res.OK {
		l.failed(s, t1, cmp.Or(res.Kind, "network"), res.RetryAfterS)
		return
	}
	reading := src.parse(res.JSON, t1)
	if reading.Windows == nil && reading.Codex == nil {
		l.failed(s, t1, "badjson", nil)
		return
	}
	l.deliver(src.id, reading, t1)
	l.set(func() {
		s.sched.OK(t1, MinIntervalMs)
		s.state = "ok"
		s.lastOkAt = jsx.Ptr(t1)
		s.kind = ""
	})
}

// Poll polls one provider when it is due. It blocks until the exchange (its own or one already in flight for
// the provider) finishes. Unknown or disabled providers return at once. Never panics.
func (l *LiveLimits) Poll(provider string) {
	i := slices.IndexFunc(sources, func(s source) bool { return s.id == provider })
	if _, on := l.o.Tokens[provider]; i < 0 || !on {
		return
	}
	l.mu.Lock()
	s := l.st[provider]
	if s.inflight != nil {
		ch := s.inflight
		l.mu.Unlock()
		<-ch
		return
	}
	if !s.sched.Due(l.now()) {
		l.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	s.inflight = ch
	l.mu.Unlock()
	defer func() {
		if recover() != nil {
			l.failed(s, l.now(), "network", nil)
		}
		l.mu.Lock()
		s.inflight = nil
		l.mu.Unlock()
		close(ch)
	}()
	l.run(sources[i], s)
}

// PollAll polls every provider concurrently and waits for all of them.
func (l *LiveLimits) PollAll() {
	var wg sync.WaitGroup
	for _, src := range sources {
		wg.Add(1)
		go func(p string) {
			defer wg.Done()
			l.Poll(p)
		}(src.id)
	}
	wg.Wait()
}

// Status is the secret-free snapshot for the health view: {provider: {state, lastOkAt, failures, kind?}}.
func (l *LiveLimits) Status() map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := map[string]any{}
	for _, src := range sources {
		s := l.st[src.id]
		var last any
		if s.lastOkAt != nil {
			last = *s.lastOkAt
		}
		e := map[string]any{"state": s.state, "lastOkAt": last, "failures": s.sched.Failures}
		if s.kind != "" {
			e["kind"] = s.kind
		}
		out[src.id] = e
	}
	return out
}
