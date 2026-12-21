// Package extras is the port of src/core/extras.js: best-effort public network extras, the OpenRouter price
// auto-fill and the provider status pages.
//
// Invariants (as in Node):
//   - No network here: Fetch is injected (internal/net, the only outbound caller, with its host allowlist). Both
//     extras are anonymous: no credential is ever sent and nothing user-specific is in a URL.
//   - Nothing here panics. A failure keeps the previous value (or none) and schedules a backoff.
//   - OpenRouter prices are a FALLBACK only (pricing consults Lookup after its own matching failed). Matching is
//     conservative (exact id, or `<vendor>/<exact name>` after lowercasing and '.'->'-'); ':free' and 0/0 entries
//     are skipped. Fetched at most once per 24 h, exponential backoff after a failure capped at 24 h; per-token
//     prices become USD per 1M tokens. ExportCache returns only entries for models seen unpriced (<= 200).
//   - While the catalog is only the partial persisted cache, a lookup miss allows one early refresh per 6 h
//     (never during a failure backoff).
//   - Provider status is fetched only on an error spike (recentErrorCount >= 3), at most once per 5 min per
//     provider; a fetched value is served from cache and hidden once older than 15 min. Text is clipped to 200
//     UTF-16 units and passed through the injected redact. Memory only.
package extras

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	knet "kulis/internal/net"
)

const OpenRouterModelsURL = "https://openrouter.ai/api/v1/models"

// StatusURLs are the public status summaries per provider.
var StatusURLs = map[string]string{
	"anthropic": "https://status.anthropic.com/api/v2/summary.json",
	"openai":    "https://status.openai.com/api/v2/summary.json",
}

const (
	hour                = 3_600_000.0
	day                 = 24 * hour
	minute              = 60_000.0
	earlyRefreshMs      = 6 * hour
	maxCacheEntries     = 200
	maxCatalog          = 5000
	spikeErrors         = 3
	statusMinIntervalMs = 5 * minute
	statusCacheMs       = 15 * minute
	textMax             = 200
)

func wallNow() float64 { return float64(time.Now().UnixMilli()) }

func fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// normID lowercases and maps '.'->'-' so OpenRouter 'claude-sonnet-4.5' meets Anthropic 'claude-sonnet-4-5'.
func normID(s string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimFunc(s, isJSSpace)), ".", "-")
}

// vendor maps Kulis provider ids to OpenRouter vendor prefixes (identity for everything else).
var vendor = map[string]string{"claude": "anthropic", "codex": "openai", "gemini": "google"}

var decimalRe = regexp.MustCompile(`(?i)^\s*\d+(?:\.\d+)?(?:e[-+]?\d+)?\s*$`)

// rate turns a USD-per-token value into a finite rate, or false: plain decimals only (no 0x10), and no overflow
// to Infinity at *1e6.
func rate(v any) (float64, bool) {
	var x float64
	switch t := v.(type) {
	case string:
		if !decimalRe.MatchString(t) {
			return 0, false
		}
		f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
		if err != nil && !strings.Contains(err.Error(), "range") {
			return 0, false
		}
		x = f
	case float64:
		x = t
	case int:
		x = float64(t)
	default:
		return 0, false
	}
	if !fin(x) || x < 0 || !fin(float64(x*1e6)) {
		return 0, false
	}
	return x, true
}

type entry struct {
	id        string
	in, out   float64
	cacheRead *float64
}

// Price is a fallback price in USD per 1M tokens (CacheRead nil = absent).
type Price struct {
	In, Out   float64
	CacheRead *float64
}

// Map is the JS view {in, out, cacheRead?}.
func (p Price) Map() map[string]any {
	m := map[string]any{"in": p.In, "out": p.Out}
	if p.CacheRead != nil {
		m["cacheRead"] = *p.CacheRead
	}
	return m
}

// Seen is one model seen unpriced locally (ExportCache input). Provider "" = none.
type Seen struct {
	Model    string
	Provider string
}

// OpenRouterPrices is createOpenRouterPrices.
type OpenRouterPrices struct {
	fetch knet.Fetch
	now   func() float64

	mu          sync.Mutex
	catalog     map[string]entry
	fetchedAt   *float64
	nextAt      float64
	nextSetAt   float64
	failures    int
	inflight    chan struct{}
	state       string
	partial     bool
	missed      bool
	lastEarlyAt float64
}

// NewOpenRouterPrices is createOpenRouterPrices({fetchJson, now, cached}). cached is the persisted
// history.json `net.openrouter` value ({fetchedAt, prices}) or nil.
func NewOpenRouterPrices(fetch knet.Fetch, now func() float64, cached any) *OpenRouterPrices {
	if now == nil {
		now = wallNow
	}
	p := &OpenRouterPrices{fetch: fetch, now: now, catalog: map[string]entry{}, state: "idle", lastEarlyAt: math.Inf(-1)}
	p.loadCached(cached)
	return p
}

func (p *OpenRouterPrices) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = wallNow()
		}
	}()
	return p.now()
}

func (p *OpenRouterPrices) loadCached(c any) {
	defer func() {
		if recover() != nil {
			p.catalog = map[string]entry{}
		}
	}()
	m, ok := c.(map[string]any)
	if !ok {
		return
	}
	fa, ok := m["fetchedAt"].(float64)
	prices, ok2 := m["prices"].(map[string]any)
	if !ok || !fin(fa) || !ok2 {
		return
	}
	n := 0
	// JS iterates in insertion order; a Go map has none, so the 200-entry bound applies in an arbitrary order
	// (the exporter never writes more than 200).
	for id, v := range prices {
		n++
		pm, ok := v.(map[string]any)
		if n > maxCacheEntries || !ok {
			continue
		}
		i, ok1 := rate(pm["inPerM"])
		o, ok2 := rate(pm["outPerM"])
		if !ok1 || !ok2 || utf16Len(id) > 200 {
			continue
		}
		if i == 0 && o == 0 {
			continue // an older cache may hold a 0/0 promo price: stays unpriced (R48-01)
		}
		e := entry{id: id, in: i, out: o}
		if cr, ok := rate(pm["cacheReadPerM"]); ok {
			e.cacheRead = &cr
		}
		p.catalog[normID(id)] = e
	}
	// A negative or future stamp (corruption, clock skew) must not block refresh: keep prices, refetch now.
	t := p.safeNow()
	if fa >= 0 && fa <= t {
		p.fetchedAt = &fa
		p.nextAt = fa + day
		p.nextSetAt = fa
	}
	p.state = "ok"
	p.partial = len(p.catalog) > 0
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func parseCatalog(j any) map[string]entry {
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	list, ok := m["data"].([]any)
	if !ok {
		return nil
	}
	out := map[string]entry{}
	for _, x := range list {
		if len(out) >= maxCatalog {
			break
		}
		row, ok := x.(map[string]any)
		if !ok {
			continue
		}
		id, ok := row["id"].(string)
		if !ok || id == "" || utf16Len(id) > 200 || strings.HasSuffix(id, ":free") {
			continue
		}
		pr, ok := row["pricing"].(map[string]any)
		if !ok {
			continue
		}
		pp, ok1 := rate(pr["prompt"])
		cc, ok2 := rate(pr["completion"])
		if !ok1 || !ok2 {
			continue
		}
		if pp == 0 && cc == 0 {
			continue // a 0/0 price is a promo or free tier, not an API price: stays unpriced (R47-02)
		}
		e := entry{id: id, in: float64(pp * 1e6), out: float64(cc * 1e6)}
		if cr, ok := rate(pr["input_cache_read"]); ok {
			v := float64(cr * 1e6)
			e.cacheRead = &v
		}
		out[normID(id)] = e
	}
	// An empty or unusable catalog is a failure: keep the old prices, back off.
	if len(out) == 0 {
		return nil
	}
	return out
}

func (p *OpenRouterPrices) doFetch() (j any, ok bool) {
	defer func() {
		if recover() != nil {
			j, ok = nil, false
		}
	}()
	if p.fetch == nil {
		return nil, false
	}
	r := p.fetch(OpenRouterModelsURL, knet.Options{})
	return r.JSON, r.OK
}

// Refresh fetches the catalog when due. Concurrent calls share one fetch. Never panics.
func (p *OpenRouterPrices) Refresh() {
	defer func() { _ = recover() }()
	p.mu.Lock()
	if ch := p.inflight; ch != nil {
		p.mu.Unlock()
		<-ch
		return
	}
	t := p.safeNow()
	// nextAt is at most a day ahead; further means the clock stepped back since it was set: due now.
	if t < p.nextAt && p.nextAt-t <= day && !(p.nextSetAt > t) {
		// failures > 0 means nextAt is a failure backoff: it must not be bypassed.
		if !(p.partial && p.missed && p.failures == 0 && (t-p.lastEarlyAt >= earlyRefreshMs || p.lastEarlyAt > t)) {
			p.mu.Unlock()
			return
		}
		p.lastEarlyAt = t
	}
	p.missed = false
	ch := make(chan struct{})
	p.inflight = ch
	p.mu.Unlock()

	defer func() {
		p.mu.Lock()
		p.inflight = nil
		p.mu.Unlock()
		close(ch)
	}()
	j, ok := p.doFetch()
	var parsed map[string]entry
	if ok {
		parsed = parseCatalog(j)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if parsed != nil {
		p.catalog = parsed
		now := p.safeNow()
		p.fetchedAt = &now
		p.nextAt = now + day
		p.nextSetAt = now
		p.failures = 0
		p.state = "ok"
		p.partial = false
		p.missed = false
		return
	}
	p.failures++
	p.nextSetAt = p.safeNow()
	p.nextAt = p.nextSetAt + math.Min(float64(15*minute*math.Pow(2, float64(p.failures-1))), day)
	p.state = "backoff"
}

// match returns the catalog entry: exact id, else `<vendor>/<exact name>`.
func (p *OpenRouterPrices) match(model, provider string) (entry, bool) {
	if model == "" || len(p.catalog) == 0 {
		return entry{}, false
	}
	m := normID(model)
	if strings.Contains(m, "/") {
		e, ok := p.catalog[m]
		return e, ok
	}
	prov := normID(provider)
	v, ok := vendor[prov]
	if !ok {
		v = prov
	}
	if v == "" {
		return entry{}, false
	}
	e, ok := p.catalog[v+"/"+m]
	return e, ok
}

// Lookup is lookup(model, provider): the fallback price or nil.
func (p *OpenRouterPrices) Lookup(model, provider string) *Price {
	p.mu.Lock()
	defer p.mu.Unlock()
	e, ok := p.match(model, provider)
	if !ok {
		if p.partial && model != "" {
			p.missed = true
		}
		return nil
	}
	out := &Price{In: e.in, Out: e.out}
	if e.cacheRead != nil {
		v := *e.cacheRead
		out.CacheRead = &v
	}
	return out
}

// ExportCache is exportCache(seenUnpriced): {fetchedAt, prices:{id:{inPerM, outPerM, cacheReadPerM?}}} limited to
// the models seen unpriced (<= 200 entries).
func (p *OpenRouterPrices) ExportCache(seen []Seen) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	prices := map[string]any{}
	n := 0
	for _, s := range seen {
		if n >= maxCacheEntries {
			break
		}
		e, ok := p.match(s.Model, s.Provider)
		if !ok {
			continue
		}
		if _, dup := prices[e.id]; dup {
			continue
		}
		v := map[string]any{"inPerM": e.in, "outPerM": e.out}
		if e.cacheRead != nil {
			v["cacheReadPerM"] = *e.cacheRead
		}
		prices[e.id] = v
		n++
	}
	// A cache whose stamp was rejected on load still carries prices: export 0 ("refresh now") rather than null.
	fa := 0.0
	if p.fetchedAt != nil {
		fa = *p.fetchedAt
	}
	return map[string]any{"fetchedAt": fa, "prices": prices}
}

// Status is {state, fetchedAt}.
func (p *OpenRouterPrices) Status() map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	var fa any
	if p.fetchedAt != nil {
		fa = *p.fetchedAt
	}
	return map[string]any{"state": p.state, "fetchedAt": fa}
}

// ---------------------------------------------------------------- provider status

type incident struct{ name, status, impact, updatedAt string }

type statusEntry struct {
	indicator, description string
	incidents              []incident
	fetchedAt              float64
}

// ProviderStatus is createProviderStatus.
type ProviderStatus struct {
	fetch  knet.Fetch
	now    func() float64
	redact func(string) string

	mu       sync.Mutex
	cache    map[string]statusEntry
	lastTry  map[string]float64
	inflight map[string]chan struct{}
}

// NewProviderStatus is createProviderStatus({fetchJson, now, redact}); redact nil = identity.
func NewProviderStatus(fetch knet.Fetch, now func() float64, redact func(string) string) *ProviderStatus {
	if now == nil {
		now = wallNow
	}
	return &ProviderStatus{fetch: fetch, now: now, redact: redact, cache: map[string]statusEntry{}, lastTry: map[string]float64{}, inflight: map[string]chan struct{}{}}
}

func (s *ProviderStatus) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = wallNow()
		}
	}()
	return s.now()
}

// isJSSpace matches the JS regex class \s.
func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// cut keeps at most textMax UTF-16 units on a code-point boundary (never half an emoji, R47-01).
func cut(s string) string {
	n := 0
	for i, r := range s {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if n+w > textMax {
			return s[:i]
		}
		n += w
	}
	return s
}

func collapseSpace(s string) string {
	var b strings.Builder
	space := false
	for _, r := range s {
		if isJSSpace(r) {
			space = true
			continue
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		b.WriteRune(r)
	}
	return b.String()
}

func (s *ProviderStatus) clip(v any) (out string) {
	str, ok := v.(string)
	if !ok {
		return ""
	}
	if !utf8.ValidString(str) {
		str = strings.ToValidUTF8(str, "\uFFFD")
	}
	t := cut(collapseSpace(str))
	if s.redact == nil {
		return t
	}
	defer func() {
		if recover() != nil {
			out = ""
		}
	}()
	return cut(s.redact(t))
}

func (s *ProviderStatus) parse(j any) *statusEntry {
	m, ok := j.(map[string]any)
	if !ok {
		return nil
	}
	st, ok := m["status"].(map[string]any)
	if !ok {
		return nil
	}
	var incs []incident
	if list, ok := m["incidents"].([]any); ok {
		for i, x := range list {
			if i >= 5 {
				break
			}
			im, _ := x.(map[string]any)
			upd := im["updated_at"]
			if upd == nil {
				upd = im["created_at"]
			}
			incs = append(incs, incident{name: s.clip(im["name"]), status: s.clip(im["status"]), impact: s.clip(im["impact"]), updatedAt: s.clip(upd)})
		}
	}
	ind := s.clip(st["indicator"])
	if ind == "" {
		ind = "none"
	}
	return &statusEntry{indicator: ind, description: s.clip(st["description"]), incidents: incs, fetchedAt: s.safeNow()}
}

func (s *ProviderStatus) doFetch(provider string) {
	defer func() { _ = recover() }() // keep the previous value
	if s.fetch == nil {
		return
	}
	r := s.fetch(StatusURLs[provider], knet.Options{})
	if !r.OK {
		return
	}
	if v := s.parse(r.JSON); v != nil {
		s.mu.Lock()
		s.cache[provider] = *v
		s.mu.Unlock()
	}
}

// MaybeFetch fetches the provider's status page when recentErrorCount >= 3 and it is due. Never panics.
func (s *ProviderStatus) MaybeFetch(provider string, recentErrorCount float64) {
	defer func() { _ = recover() }()
	if _, known := StatusURLs[provider]; !known || !(recentErrorCount >= spikeErrors) {
		return
	}
	t := s.safeNow()
	s.mu.Lock()
	if ch, ok := s.inflight[provider]; ok {
		s.mu.Unlock()
		<-ch
		return
	}
	if hit, ok := s.cache[provider]; ok && t >= hit.fetchedAt && t-hit.fetchedAt < statusCacheMs {
		s.mu.Unlock()
		return // fresh cache: no fetch
	}
	lt, ok := s.lastTry[provider]
	if !ok {
		lt = math.Inf(-1)
	}
	if lt <= t && t-lt < statusMinIntervalMs {
		s.mu.Unlock()
		return // lt > t: the clock stepped back, try again
	}
	s.lastTry[provider] = t
	ch := make(chan struct{})
	s.inflight[provider] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.inflight, provider)
		s.mu.Unlock()
		close(ch)
	}()
	s.doFetch(provider)
}

// Get is get(): {provider: {indicator, description, incidents:[{name, status, impact, updatedAt}], fetchedAt}},
// without entries older than 15 min or stamped in the future (the clock stepped back).
func (s *ProviderStatus) Get() map[string]any {
	t := s.safeNow()
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]any{}
	for p, v := range s.cache {
		if t-v.fetchedAt > statusCacheMs || v.fetchedAt > t+60_000 {
			continue
		}
		incs := make([]any, 0, len(v.incidents))
		for _, i := range v.incidents {
			incs = append(incs, map[string]any{"name": i.name, "status": i.status, "impact": i.impact, "updatedAt": i.updatedAt})
		}
		out[p] = map[string]any{"indicator": v.indicator, "description": v.description, "incidents": incs, "fetchedAt": v.fetchedAt}
	}
	return out
}
