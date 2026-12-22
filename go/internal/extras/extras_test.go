package extras

import (
	"encoding/json"
	"math"
	"reflect"
	"sort"
	"strings"
	"testing"
	"unicode/utf16"

	knet "kulis/internal/net"
)

const H = 3_600_000.0
const MIN = 60_000.0

type clk struct{ t float64 }

func newClock() *clk                 { return &clk{t: 1_700_000_000_000} }
func (c *clk) now() float64          { return c.t }
func (c *clk) adv(ms float64)        { c.t += ms }
func ok(j any) knet.Result           { return knet.Result{OK: true, Status: 200, JSON: j} }
func orBody(rows ...any) knet.Result { return ok(map[string]any{"data": rows}) }

func row(id string, prompt, completion any, extra map[string]any) map[string]any {
	p := map[string]any{"prompt": prompt, "completion": completion}
	for k, v := range extra {
		p[k] = v
	}
	return map[string]any{"id": id, "pricing": p}
}

func fixed(r knet.Result) knet.Fetch { return func(string, knet.Options) knet.Result { return r } }

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestConstants(t *testing.T) {
	if OpenRouterModelsURL != "https://openrouter.ai/api/v1/models" || StatusURLs["anthropic"] != "https://status.anthropic.com/api/v2/summary.json" || StatusURLs["openai"] != "https://status.openai.com/api/v2/summary.json" {
		t.Fatal()
	}
}

func TestConvertAndExactLookup(t *testing.T) {
	c := newClock()
	var urls []string
	p := NewOpenRouterPrices(func(u string, _ knet.Options) knet.Result {
		urls = append(urls, u)
		return orBody(row("acme/foo-model", "0.000003", "0.000015", map[string]any{"input_cache_read": "0.0000003"}))
	}, c.now, nil)
	p.Refresh()
	if urls[0] != OpenRouterModelsURL {
		t.Fatal(urls)
	}
	r := p.Lookup("acme/foo-model", "")
	if r == nil || !near(r.In, 3) || !near(r.Out, 15) || r.CacheRead == nil || !near(*r.CacheRead, 0.3) {
		t.Fatal(r)
	}
	if _, has := r.Map()["cacheRead"]; !has {
		t.Fatal()
	}
}

func TestLookupNotFuzzy(t *testing.T) {
	p := NewOpenRouterPrices(fixed(orBody(row("acme/foo-model", "0.000001", "0.000002", nil))), newClock().now, nil)
	p.Refresh()
	if p.Lookup("foo-model", "acme") == nil || p.Lookup("Foo.Model", "ACME") == nil {
		t.Fatal()
	}
	for _, c := range [][2]string{{"foo-model", "other"}, {"foo-mod", "acme"}, {"foo-model-2", "acme"}, {"acme/foo", ""}, {"unknown", ""}, {"", "acme"}} {
		if p.Lookup(c[0], c[1]) != nil {
			t.Fatal(c)
		}
	}
}

func TestBadPrices(t *testing.T) {
	p := NewOpenRouterPrices(fixed(orBody(row("x/neg", "-0.000001", "0.000002", nil), row("x/nan", "abc", "0.000002", nil),
		row("x/inf", "0.000001", "Infinity", nil), row("x/good", "0.000001", "0.000002", nil), row("x/free:free", "0.000001", "0.000002", nil))), newClock().now, nil)
	p.Refresh()
	for _, id := range []string{"x/neg", "x/nan", "x/inf", "x/free:free"} {
		if p.Lookup(id, "") != nil {
			t.Fatal(id)
		}
	}
	if p.Lookup("x/good", "") == nil {
		t.Fatal()
	}
}

func TestOncePerDay(t *testing.T) {
	c := newClock()
	n := 0
	p := NewOpenRouterPrices(func(string, knet.Options) knet.Result { n++; return orBody(row("a/b", "0.000001", "0.000001", nil)) }, c.now, nil)
	p.Refresh()
	p.Refresh()
	if n != 1 {
		t.Fatal(n)
	}
	c.adv(23 * H)
	p.Refresh()
	if n != 1 {
		t.Fatal()
	}
	c.adv(2 * H)
	p.Refresh()
	if n != 2 {
		t.Fatal()
	}
}

func TestCachedYoungAndStale(t *testing.T) {
	c := newClock()
	n := 0
	f := func(string, knet.Options) knet.Result { n++; return orBody(row("a/new", "0.000001", "0.000001", nil)) }
	p := NewOpenRouterPrices(f, c.now, map[string]any{"fetchedAt": c.t - 2*H, "prices": map[string]any{"a/cached": map[string]any{"inPerM": 1.5, "outPerM": 7.0}}})
	p.Refresh()
	if n != 0 {
		t.Fatal()
	}
	if r := p.Lookup("a/cached", ""); r == nil || r.In != 1.5 || r.Out != 7 {
		t.Fatal(r)
	}
	p2 := NewOpenRouterPrices(f, c.now, map[string]any{"fetchedAt": c.t - 25*H, "prices": map[string]any{"a/cached": map[string]any{"inPerM": 1.0, "outPerM": 2.0}}})
	p2.Refresh()
	if n != 1 {
		t.Fatal()
	}
}

func TestFailureBackoff(t *testing.T) {
	c := newClock()
	n := 0
	p := NewOpenRouterPrices(func(string, knet.Options) knet.Result { n++; return knet.Result{Kind: "network"} }, c.now, nil)
	p.Refresh()
	p.Refresh()
	if n != 1 {
		t.Fatal()
	}
	for i := 0; i < 12; i++ {
		c.adv(25 * H)
		p.Refresh()
	}
	if n != 13 || p.Lookup("anything", "") != nil || p.Status()["state"] != "backoff" {
		t.Fatal(n)
	}
}

func TestPanicsAndMalformed(t *testing.T) {
	p1 := NewOpenRouterPrices(func(string, knet.Options) knet.Result { panic("boom") }, newClock().now, nil)
	p1.Refresh()
	for _, body := range []knet.Result{ok(nil), ok(map[string]any{}), ok(map[string]any{"data": "x"}), ok(map[string]any{"data": []any{nil, 1.0, map[string]any{}}})} {
		p := NewOpenRouterPrices(fixed(body), newClock().now, nil)
		p.Refresh()
		if p.Lookup("a/b", "") != nil {
			t.Fatal()
		}
	}
	NewOpenRouterPrices(nil, nil, "garbage").Refresh()
}

func TestExportCache(t *testing.T) {
	var rows []any
	var seen []Seen
	for i := 0; i < 300; i++ {
		id := "v/m" + itoa(i)
		rows = append(rows, row(id, "0.000001", "0.000002", nil))
		seen = append(seen, Seen{Model: id})
	}
	c := newClock()
	p := NewOpenRouterPrices(fixed(orBody(rows...)), c.now, nil)
	p.Refresh()
	some := p.ExportCache([]Seen{{Model: "v/m1"}, {Model: "v/m2"}, {Model: "not/there"}})
	if some["fetchedAt"] != c.t {
		t.Fatal(some)
	}
	pr := some["prices"].(map[string]any)
	var keys []string
	for k := range pr {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if !reflect.DeepEqual(keys, []string{"v/m1", "v/m2"}) || !reflect.DeepEqual(pr["v/m1"], map[string]any{"inPerM": 1.0, "outPerM": 2.0}) {
		t.Fatal(pr)
	}
	if len(p.ExportCache(seen)["prices"].(map[string]any)) > 200 || len(p.ExportCache(nil)["prices"].(map[string]any)) != 0 {
		t.Fatal()
	}
}

func itoa(i int) string { b, _ := json.Marshal(i); return string(b) }

func TestStatus(t *testing.T) {
	c := newClock()
	p := NewOpenRouterPrices(fixed(orBody(row("a/b", "0.000001", "0.000001", nil))), c.now, nil)
	if !reflect.DeepEqual(p.Status(), map[string]any{"state": "idle", "fetchedAt": nil}) {
		t.Fatal(p.Status())
	}
	p.Refresh()
	if s := p.Status(); s["fetchedAt"] != c.t || s["state"] != "ok" {
		t.Fatal(s)
	}
}

func TestPartialCacheEarlyRefresh(t *testing.T) {
	c := newClock()
	calls := 0
	fail := false
	f := func(string, knet.Options) knet.Result {
		calls++
		if fail {
			return knet.Result{}
		}
		return orBody(row("acme/old-model", "0.000001", "0.000002", nil), row("acme/new-model", "0.000003", "0.000004", nil))
	}
	p := NewOpenRouterPrices(f, c.now, map[string]any{"fetchedAt": c.t - 2*H, "prices": map[string]any{"acme/old-model": map[string]any{"inPerM": 1.0, "outPerM": 2.0}}})
	p.Refresh()
	if calls != 0 || p.Lookup("old-model", "acme") == nil || p.Lookup("new-model", "acme") != nil {
		t.Fatal()
	}
	fail = true
	p.Refresh()
	if calls != 1 || p.Lookup("new-model", "acme") != nil {
		t.Fatal("the miss triggers an early refresh")
	}
	c.adv(10 * MIN)
	fail = false
	p.Lookup("new-model", "acme")
	p.Refresh()
	if calls != 1 {
		t.Fatal("failure backoff still holds")
	}
	c.adv(7 * H)
	p.Lookup("new-model", "acme")
	p.Refresh()
	if calls != 2 || p.Lookup("new-model", "acme") == nil {
		t.Fatal(calls)
	}
	c.adv(7 * H)
	p.Lookup("never-seen", "acme")
	p.Refresh()
	if calls != 2 {
		t.Fatal()
	}
}

func TestR47_02And48_01ZeroPrices(t *testing.T) {
	p := NewOpenRouterPrices(fixed(orBody(row("acme/stealth", "0", "0", nil), row("acme/real", "0.000001", "0.000002", nil))), newClock().now, nil)
	p.Refresh()
	if p.Lookup("acme/stealth", "") != nil || p.Lookup("acme/real", "") == nil {
		t.Fatal()
	}
	c := newClock()
	p2 := NewOpenRouterPrices(fixed(orBody()), c.now, map[string]any{"fetchedAt": c.t - H, "prices": map[string]any{"x/y": map[string]any{"inPerM": 0.0, "outPerM": 0.0}, "x/z": map[string]any{"inPerM": 1.0, "outPerM": 2.0}}})
	if p2.Lookup("x/y", "") != nil || p2.Lookup("x/z", "") == nil {
		t.Fatal()
	}
}

// R5-01: a price cache loaded with a future fetchedAt survives the next export/load round trip.
func TestR5_01FutureStamp(t *testing.T) {
	prices := map[string]any{"acme/foo": map[string]any{"inPerM": 3.0, "outPerM": 15.0}}
	now := func() float64 { return 1000 }
	p := NewOpenRouterPrices(fixed(knet.Result{}), now, map[string]any{"fetchedAt": 5000.0, "prices": prices})
	out := p.ExportCache([]Seen{{Model: "acme/foo"}})
	if out["prices"].(map[string]any)["acme/foo"] == nil {
		t.Fatal(out)
	}
	// through JSON, as history.json does
	b, _ := json.Marshal(out)
	var back any
	json.Unmarshal(b, &back)
	p2 := NewOpenRouterPrices(fixed(knet.Result{}), now, back)
	if p2.Lookup("acme/foo", "") == nil {
		t.Fatal("prices must not be dropped after a restart")
	}
}

// R29-01: an OpenRouter catalog with no usable entries does not wipe the cached prices.
func TestR29_01(t *testing.T) {
	tm := 1e12
	resp := ok(map[string]any{"data": []any{row("anthropic/claude-x", "0.000001", "0.000002", nil)}})
	p := NewOpenRouterPrices(func(string, knet.Options) knet.Result { return resp }, func() float64 { return tm }, nil)
	p.Refresh()
	if p.Lookup("claude-x", "claude") == nil {
		t.Fatal()
	}
	for _, bad := range []any{map[string]any{"data": []any{}}, map[string]any{"data": []any{row("anthropic/claude-x", map[string]any{"a": 1.0}, 2.0, nil)}}} {
		tm += 25 * H
		resp = ok(bad)
		p.Refresh()
		if p.Lookup("claude-x", "claude") == nil {
			t.Fatal(bad)
		}
	}
}

// R85-01: an OpenRouter price that overflows or is not a decimal leaves the model unpriced.
func TestR85_01(t *testing.T) {
	p := NewOpenRouterPrices(fixed(ok(map[string]any{"data": []any{
		row("a/over", "1e303", "0.000002", nil), row("a/hex", "0x10", "0.000002", nil), row("a/ok", "1e-6", "0.000002", nil),
	}})), func() float64 { return 1e12 }, nil)
	p.Refresh()
	if p.Lookup("over", "a") != nil || p.Lookup("hex", "a") != nil {
		t.Fatal()
	}
	if r := p.Lookup("ok", "a"); r == nil || !near(r.In, 1) || !near(r.Out, 2) {
		t.Fatal(r)
	}
}

// ---- provider status

func summary(indicator string, incidents ...any) knet.Result {
	return ok(map[string]any{"status": map[string]any{"indicator": indicator, "description": "Partially Degraded Service"}, "incidents": incidents})
}

func inc(over map[string]any) map[string]any {
	m := map[string]any{"name": "Elevated errors", "status": "investigating", "impact": "minor", "updated_at": "2026-01-01T00:00:00Z"}
	for k, v := range over {
		m[k] = v
	}
	return m
}

func TestStatusSpikeOnly(t *testing.T) {
	var urls []string
	s := NewProviderStatus(func(u string, _ knet.Options) knet.Result { urls = append(urls, u); return summary("minor") }, newClock().now, nil)
	s.MaybeFetch("anthropic", 0)
	s.MaybeFetch("anthropic", 2)
	if len(urls) != 0 || s.Get()["anthropic"] != nil {
		t.Fatal()
	}
	s.MaybeFetch("anthropic", 3)
	if !reflect.DeepEqual(urls, []string{StatusURLs["anthropic"]}) {
		t.Fatal(urls)
	}
	s.MaybeFetch("openai", 10)
	if urls[1] != StatusURLs["openai"] {
		t.Fatal()
	}
	s.MaybeFetch("nope", 9)
	if len(urls) != 2 {
		t.Fatal()
	}
}

func TestStatusThrottle(t *testing.T) {
	c := newClock()
	n := 0
	good := false
	s := NewProviderStatus(func(string, knet.Options) knet.Result {
		n++
		if good {
			return summary("minor")
		}
		return knet.Result{Kind: "http"}
	}, c.now, nil)
	s.MaybeFetch("anthropic", 5)
	c.adv(4 * MIN)
	s.MaybeFetch("anthropic", 5)
	if n != 1 {
		t.Fatal()
	}
	c.adv(2 * MIN)
	good = true
	s.MaybeFetch("anthropic", 5)
	if n != 2 {
		t.Fatal()
	}
	c.adv(6 * MIN)
	s.MaybeFetch("anthropic", 5)
	if n != 2 {
		t.Fatal("fresh success is served from the 15 min cache")
	}
	c.adv(10 * MIN)
	s.MaybeFetch("anthropic", 5)
	if n != 3 {
		t.Fatal()
	}
	s.MaybeFetch("openai", 5)
	if n != 4 {
		t.Fatal()
	}
}

func TestStatusShapeClipRedact(t *testing.T) {
	c := newClock()
	long := strings.Repeat("x", 500)
	s := NewProviderStatus(fixed(summary("major", inc(map[string]any{"name": long}), inc(map[string]any{"name": "has  SECRETWORD\ninside"}))), c.now,
		func(x string) string { return strings.ReplaceAll(x, "SECRETWORD", "[redacted]") })
	s.MaybeFetch("anthropic", 4)
	a := s.Get()["anthropic"].(map[string]any)
	if a["indicator"] != "major" || a["description"] != "Partially Degraded Service" || a["fetchedAt"] != c.t {
		t.Fatal(a)
	}
	incs := a["incidents"].([]any)
	if len(incs) != 2 {
		t.Fatal()
	}
	i0 := incs[0].(map[string]any)
	for _, k := range []string{"name", "status", "impact", "updatedAt"} {
		if _, has := i0[k]; !has {
			t.Fatal(k)
		}
	}
	if len(i0["name"].(string)) != 200 || i0["updatedAt"] != "2026-01-01T00:00:00Z" {
		t.Fatal()
	}
	b, _ := json.Marshal(s.Get())
	if strings.Contains(string(b), "SECRETWORD") || incs[1].(map[string]any)["name"] != "has [redacted] inside" {
		t.Fatal(string(b))
	}
	// a panicking redactor blanks the text
	s2 := NewProviderStatus(fixed(summary("major")), c.now, func(string) string { panic("x") })
	s2.MaybeFetch("openai", 3)
	if v := s2.Get()["openai"].(map[string]any); v["indicator"] != "none" || v["description"] != "" {
		t.Fatal(v)
	}
}

func TestStatusFailureKeepsValue(t *testing.T) {
	c := newClock()
	mode := "ok"
	s := NewProviderStatus(func(string, knet.Options) knet.Result {
		switch mode {
		case "ok":
			return summary("minor", inc(nil))
		case "throw":
			panic("x")
		}
		return knet.Result{Kind: "timeout"}
	}, c.now, nil)
	s.MaybeFetch("anthropic", 3)
	before, _ := json.Marshal(s.Get()["anthropic"])
	mode = "fail"
	c.adv(6 * MIN)
	s.MaybeFetch("anthropic", 3)
	after, _ := json.Marshal(s.Get()["anthropic"])
	if string(after) != string(before) {
		t.Fatal()
	}
	mode = "throw"
	c.adv(6 * MIN)
	s.MaybeFetch("anthropic", 3)
	after, _ = json.Marshal(s.Get()["anthropic"])
	if string(after) != string(before) {
		t.Fatal()
	}
}

func TestStatusMalformed(t *testing.T) {
	for _, body := range []knet.Result{ok(nil), ok(map[string]any{}), ok(map[string]any{"status": 5.0}), ok(map[string]any{"status": map[string]any{}, "incidents": "x"})} {
		s := NewProviderStatus(fixed(body), newClock().now, nil)
		s.MaybeFetch("anthropic", 9)
		s.Get()
	}
	s := NewProviderStatus(fixed(ok(map[string]any{"status": map[string]any{}, "incidents": []any{nil, "x"}})), newClock().now, nil)
	s.MaybeFetch("anthropic", 9)
	if v := s.Get()["anthropic"].(map[string]any); len(v["incidents"].([]any)) != 2 || v["indicator"] != "none" {
		t.Fatal(v)
	}
}

// R47-01: status text clipped at 200 units never ends in half a surrogate pair.
func TestR47_01(t *testing.T) {
	s := NewProviderStatus(fixed(ok(map[string]any{"status": map[string]any{"indicator": "minor", "description": strings.Repeat("a", 199) + "\U0001F600tail"},
		"incidents": []any{inc(map[string]any{"name": strings.Repeat("b", 199) + "\U0001F600"})}})), newClock().now, nil)
	s.MaybeFetch("anthropic", 5)
	a := s.Get()["anthropic"].(map[string]any)
	for _, x := range []string{a["description"].(string), a["incidents"].([]any)[0].(map[string]any)["name"].(string)} {
		u := utf16.Encode([]rune(x))
		if len(u) > 200 || x != strings.Repeat(x[:1], 199) {
			t.Fatal(len(u), x)
		}
	}
}

// R12-07 (extras part): a clock stepped back weeks does not freeze prices or status.
func TestR12_07(t *testing.T) {
	D := 24 * H
	tm := 1_800_000_000_000.0 + 30*D
	now := func() float64 { return tm }
	calls := map[string]int{}
	fj := func(u string, _ knet.Options) knet.Result {
		if strings.Contains(u, "status") {
			calls["status"]++
			return ok(map[string]any{"status": map[string]any{"indicator": "major", "description": "x"}, "incidents": []any{map[string]any{"name": "old"}}})
		}
		calls["or"]++
		return orBody(row("x/y", "0.000001", "0.000002", nil))
	}
	ps := NewProviderStatus(fj, now, nil)
	or := NewOpenRouterPrices(fj, now, nil)
	ps.MaybeFetch("anthropic", 5)
	or.Refresh()
	tm -= 30 * D
	if ps.Get()["anthropic"] != nil {
		t.Fatal("a status fetched in the future is not shown")
	}
	for i := 0; i < 10; i++ {
		tm += 60e3
		ps.MaybeFetch("anthropic", 5)
		or.Refresh()
	}
	if calls["status"] < 2 || calls["or"] < 2 {
		t.Fatal(calls)
	}
}
