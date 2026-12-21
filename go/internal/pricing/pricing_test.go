package pricing

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"kulis/internal/event"
)

// Ports of test/pricing.test.js, test/pricing-fallback.test.js and test/pricing-rates.test.js, plus a parity replay
// of pricing.js / context.js verdicts over the bundled tables (testdata/parity.json, from testdata_gen.mjs).

const bundledPath = "../../../pricing/pricing.json"

func T(in, out, cr, cw int64) *event.Tokens {
	return &event.Tokens{In: in, Out: out, CacheRead: cr, CacheWrite: cw}
}

func f64(v float64) *float64 { return &v }

func writeJSON(t *testing.T, dir, name string, v any) string {
	t.Helper()
	b, _ := json.Marshal(v)
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func tableFrom(t *testing.T, models []any, providers map[string]any, overrideModels []any) *Table {
	t.Helper()
	dir := t.TempDir()
	if providers == nil {
		providers = map[string]any{}
	}
	p := writeJSON(t, dir, "pricing.json", map[string]any{"updated": "2026-01-01", "providers": providers, "models": models})
	if overrideModels == nil {
		return Load(p, "")
	}
	o := writeJSON(t, dir, "override.json", map[string]any{"updated": "2026-02-01", "providers": map[string]any{}, "models": overrideModels})
	return Load(p, o)
}

func m(kv ...any) map[string]any {
	out := map[string]any{}
	for i := 0; i+1 < len(kv); i += 2 {
		out[kv[i].(string)] = kv[i+1]
	}
	return out
}

func TestAC10Bundled(t *testing.T) {
	table := Load(bundledPath, "")
	if s, ok := table.Updated.(string); !ok || s == "" {
		t.Fatal("updated must be a string")
	}
	if len(table.Warnings) != 0 {
		t.Fatal(table.Warnings)
	}
	if MatchModel(table, "totally-unknown-model-zzz-9000", "mystery-provider") != nil {
		t.Fatal("unknown matched")
	}
	hits := 0
	for _, c := range [][2]string{{"claude-sonnet-4-5", "anthropic"}, {"claude-opus-4-1", "anthropic"}, {"gpt-5", "openai"}, {"claude-3-5-sonnet-20241022", "anthropic"}} {
		if MatchModel(table, c[0], c[1]) != nil {
			hits++
		}
	}
	if hits == 0 {
		t.Fatal("no paid model priced")
	}
}

func TestAC10BadOverride(t *testing.T) {
	dir := t.TempDir()
	base := Load(bundledPath, "")
	bad := filepath.Join(dir, "bad.json")
	os.WriteFile(bad, []byte("{ not json !!!"), 0o644)
	t1 := Load(bundledPath, bad)
	if len(t1.Warnings) == 0 {
		t.Fatal("expected warning")
	}
	shape := filepath.Join(dir, "shape.json")
	os.WriteFile(shape, []byte("[1,2,3]"), 0o644)
	if w := Load(bundledPath, shape).Warnings; len(w) != 1 || w[0] != "override ignored: not a JSON object" {
		t.Fatal(w)
	}
	if w := Load(bundledPath, filepath.Join(dir, "missing.json")).Warnings; len(w) != 0 {
		t.Fatal(w)
	}
	u := Usage{Model: "meta/llama-3.3-70b-instruct", Provider: "nvidia-nim", Tokens: T(1000, 1000, 0, 0)}
	if !reflect.DeepEqual(PriceUsage(t1, u), PriceUsage(base, u)) {
		t.Fatal("bad override changed prices")
	}
	if w := Load(filepath.Join(dir, "nope.json"), "").Warnings; len(w) != 1 {
		t.Fatal(w)
	}
}

func TestAC10Free(t *testing.T) {
	table := Load(bundledPath, "")
	if BillingOf(table, "nvidia-nim") != "free" {
		t.Fatal("nim must be free")
	}
	priced := 0
	for _, model := range []string{"stepfun-ai/step-5-preview", "z-ai/glm-5.3-flash", "deepseek-ai/deepseek-v4-1-flash-1017",
		"mistralai/mistral-large-4-1t-a52b", "minimaxai/minimax-m3.1-flash", "moonshotai/kimi-k3"} {
		r := PriceUsage(table, Usage{Model: model, Provider: "nvidia-nim", Tokens: T(1e6, 1e6, 0, 0)})
		if r.Basis == "unpriced" {
			continue
		}
		priced++
		if *r.BilledUsd != 0 || r.Basis != "notional" || *r.ApiEquivalentUsd <= 0 {
			t.Fatalf("%s %+v", model, r)
		}
		r2 := PriceUsage(table, Usage{Model: model, Provider: "nvidia-nim", Tokens: T(1e6, 1e6, 0, 0), ReportedCost: f64(7)})
		if *r2.BilledUsd != 0 || r2.Basis != "notional" {
			t.Fatal("reportedCost turned free into billed")
		}
	}
	if priced == 0 {
		t.Fatal("no NIM model priced")
	}
}

func TestAC10Billed(t *testing.T) {
	table := Load(bundledPath, "")
	r := PriceUsage(table, Usage{Model: "gpt-5", Provider: "openai", Tokens: T(1000, 500, 0, 0), ReportedCost: f64(0.1234)})
	if r.Basis != "billed" || *r.BilledUsd != 0.1234 || r.ApiEquivalentUsd == nil {
		t.Fatalf("%+v", r)
	}
}

func TestAC10Unpriced(t *testing.T) {
	table := Load(bundledPath, "")
	u := Usage{Model: "brand-new-model-x1", Provider: "mystery-provider", Tokens: T(1234, 56, 0, 0)}
	if r := PriceUsage(table, u); r.Basis != "unpriced" || r.BilledUsd != nil || r.ApiEquivalentUsd != nil {
		t.Fatalf("%+v", r)
	}
	p := NewPricer(table, nil)
	if len(p.UnpricedModels()) != 0 {
		t.Fatal("not empty")
	}
	p.Price(u)
	p.Price(u)
	list := p.UnpricedList()
	if len(list) != 1 || list[0].Model != "brand-new-model-x1" || list[0].Provider != "mystery-provider" || list[0].Tokens != 2*(1234+56) {
		t.Fatalf("%+v", list)
	}
	// keyed records: replace semantics
	p.Price(Usage{Key: "k1", Model: "m2", Tokens: T(10, 0, 0, 0)})
	p.Price(Usage{Key: "k1", Model: "m2", Tokens: T(20, 0, 0, 0)})
	view := p.UnpricedModels()
	if !reflect.DeepEqual(view[1], map[string]any{"model": "m2", "provider": nil, "tokens": 20.0}) {
		t.Fatalf("%v", view)
	}
	// re-pricing a key as priced removes it
	p.Price(Usage{Key: "k1", Model: "gpt-5", Provider: "openai", Tokens: T(20, 0, 0, 0)})
	if len(p.UnpricedList()) != 1 {
		t.Fatalf("%v", p.UnpricedList())
	}
}

func TestAC10Linear(t *testing.T) {
	table := Load(bundledPath, "")
	a := PriceUsage(table, Usage{Model: "claude-sonnet-4-5", Provider: "anthropic", Tokens: T(100000, 50000, 20000, 10000)}).ApiEquivalentUsd
	b := PriceUsage(table, Usage{Model: "claude-sonnet-4-5", Provider: "anthropic", Tokens: T(200000, 100000, 40000, 20000)}).ApiEquivalentUsd
	if *a <= 0 || math.Abs(*b-2**a) > 1e-9*math.Max(1, *b) {
		t.Fatal(*a, *b)
	}
	if z := PriceUsage(table, Usage{Model: "claude-sonnet-4-5", Provider: "anthropic", Tokens: T(0, 0, 0, 0)}).ApiEquivalentUsd; *z != 0 {
		t.Fatal(*z)
	}
	if BillingOf(table, "nope-provider") != "unknown" {
		t.Fatal("billing")
	}
}

func TestA12Fallback(t *testing.T) {
	known := []any{m("match", "known-model", "inputPerM", 1.0, "outputPerM", 2.0)}
	var calls [][2]string
	p := NewPricer(tableFrom(t, known, nil, nil), func(model, provider string) *FallbackPrice {
		calls = append(calls, [2]string{model, provider})
		return &FallbackPrice{In: 2, Out: 10}
	})
	r := p.Price(Usage{Key: "fk1", Model: "mystery-model-q", Provider: "acme", Tokens: T(1e6, 1e6, 0, 0)})
	if r.Source != "openrouter" || math.Abs(*r.ApiEquivalentUsd-12) > 1e-9 || calls[0] != [2]string{"mystery-model-q", "acme"} {
		t.Fatalf("%+v %v", r, calls)
	}
	n := 0
	p = NewPricer(tableFrom(t, known, nil, nil), func(string, string) *FallbackPrice { n++; return &FallbackPrice{In: 999, Out: 999} })
	r = p.Price(Usage{Key: "fk2", Model: "known-model", Provider: "acme", Tokens: T(1e6, 1e6, 0, 0)})
	if n != 0 || r.Source == "openrouter" || math.Abs(*r.ApiEquivalentUsd-3) > 1e-9 {
		t.Fatalf("%+v", r)
	}
	tbl := tableFrom(t, []any{m("match", "a-model", "inputPerM", 1.0, "outputPerM", 2.0)}, nil, []any{m("match", "ovr-model", "inputPerM", 4.0, "outputPerM", 6.0)})
	p = NewPricer(tbl, func(string, string) *FallbackPrice { n++; return &FallbackPrice{In: 999, Out: 999} })
	r = p.Price(Usage{Key: "fk3", Model: "ovr-model", Provider: "acme", Tokens: T(1e6, 1e6, 0, 0)})
	if n != 0 || math.Abs(*r.ApiEquivalentUsd-10) > 1e-9 || r.Source != "" {
		t.Fatalf("%+v", r)
	}
	p = NewPricer(tableFrom(t, known, nil, nil), func(string, string) *FallbackPrice { return nil })
	r = p.Price(Usage{Key: "fk4", Model: "nobody-prices-this", Provider: "acme", Tokens: T(1e6, 1e6, 0, 0)})
	if r.ApiEquivalentUsd != nil || r.Source != "" || len(p.UnpricedList()) != 1 {
		t.Fatalf("%+v", r)
	}
	p = NewPricer(tableFrom(t, known, nil, nil), func(model, _ string) *FallbackPrice {
		if model == "or-model" {
			return &FallbackPrice{In: 1, Out: 1}
		}
		return nil
	})
	for i, model := range []string{"known-model", "or-model", "none-model"} {
		p.Price(Usage{Key: "k" + string(rune('a'+i)), Model: model, Provider: "acme", Tokens: T(1e6, 1e6, 0, 0)})
	}
	if l := p.UnpricedList(); len(l) != 1 || l[0].Model != "none-model" {
		t.Fatalf("%+v", l)
	}
	// invalid fallback rates leave the model unpriced
	p = NewPricer(tableFrom(t, known, nil, nil), func(string, string) *FallbackPrice { return &FallbackPrice{In: math.NaN(), Out: 1} })
	if r := p.Price(Usage{Model: "q", Tokens: T(1, 1, 0, 0)}); r.Basis != "unpriced" {
		t.Fatalf("%+v", r)
	}
	// a panicking fallback is contained
	p = NewPricer(tableFrom(t, known, nil, nil), func(string, string) *FallbackPrice { panic("boom") })
	if r := p.Price(Usage{Model: "q", Tokens: T(1, 1, 0, 0)}); r.Basis != "unpriced" {
		t.Fatalf("%+v", r)
	}
}

func TestAC9Rates(t *testing.T) {
	r := NewPricer(tableFrom(t, []any{m("match", "rated-model*", "inputPerM", 3.0, "outputPerM", 15.0, "cacheReadPerM", 0.3, "cacheWritePerM", 3.75)}, nil, nil), nil).Rates("rated-model-1", "someprov")
	if r == nil || *r.InputPerM != 3 || *r.CacheReadPerM != 0.3 {
		t.Fatalf("%+v", r)
	}
	r = NewPricer(tableFrom(t, []any{m("match", "bare-model", "inputPerM", 2.0, "outputPerM", 9.0)}, nil, nil), nil).Rates("bare-model", "x")
	if r == nil || *r.InputPerM != 2 || r.CacheReadPerM != nil {
		t.Fatalf("%+v", r)
	}
	if NewPricer(Load(bundledPath, ""), nil).Rates("totally-unknown-model-zzz-9000", "mystery-provider") != nil {
		t.Fatal("unmatched must be nil")
	}
	tbl := tableFrom(t, []any{
		m("match", "dup-model", "provider", "a", "inputPerM", 1.0, "outputPerM", 2.0, "cacheReadPerM", 0.1),
		m("match", "dup-model", "inputPerM", 5.0, "outputPerM", 6.0, "cacheReadPerM", 0.5),
	}, nil, nil)
	p := NewPricer(tbl, nil)
	if *p.Rates("dup-model", "a").InputPerM != 1 || *p.Rates("dup-model", "b").InputPerM != 5 {
		t.Fatal("first match / provider restriction")
	}
	for _, prov := range []string{"a", "b"} {
		usd := PriceUsage(tbl, Usage{Model: "dup-model", Provider: prov, Tokens: T(1e6, 0, 0, 0)}).ApiEquivalentUsd
		if math.Abs(*usd-*p.Rates("dup-model", prov).InputPerM) > 1e-9 {
			t.Fatal(prov)
		}
	}
	bt := Load(bundledPath, "")
	bp := NewPricer(bt, nil)
	for _, c := range [][2]string{{"claude-sonnet-4-5", "anthropic"}, {"gpt-5", "openai"}, {"meta/llama-3.3-70b-instruct", "nvidia-nim"}, {"nope-xyz", "nope"}} {
		rates := bp.Rates(c[0], c[1])
		priced := PriceUsage(bt, Usage{Model: c[0], Provider: c[1], Tokens: T(1e6, 0, 0, 0)})
		if priced.Basis == "unpriced" {
			if rates != nil {
				t.Fatal(c)
			}
			continue
		}
		if rates == nil || math.Abs(*rates.InputPerM-*priced.ApiEquivalentUsd) > 1e-9 {
			t.Fatal(c)
		}
	}
}

func TestAC9Matchers(t *testing.T) {
	g := GlobToRegExp("claude-*-4?")
	if !g.Test("claude-opus-45") || !g.Test("CLAUDE-sonnet-4x") || g.Test("claude-opus-4") {
		t.Fatal("glob")
	}
	if !GlobToRegExp("a.b+c").Test("A.B+C") || GlobToRegExp("a.b").Test("axb") {
		t.Fatal("glob escaping")
	}
	mc, err := CompileMatcher("claude-opus*")
	if err != nil || !mc.Test("CLAUDE-OPUS-4") {
		t.Fatal("compile glob")
	}
	re, err := CompileMatcher(`/qwen\d/i`)
	if err != nil || !re.Test("xx-Qwen4") {
		t.Fatal("compile regex")
	}
	re, _ = CompileMatcher(`/Qwen\d/g`) // g dropped, default i kept only when no flags remain
	if !re.Test("qwen4") {
		t.Fatal("default i")
	}
	if _, err := CompileMatcher("/(/i"); err == nil {
		t.Fatal("invalid regex must error")
	}
	if _, err := CompileMatcher("/x/q"); err == nil {
		t.Fatal("invalid flags must error")
	}
}

func TestPrepareWarnings(t *testing.T) {
	tbl := tableFrom(t, []any{
		m("match", "ok", "inputPerM", 1.0, "outputPerM", 1.0, "source", "openrouter"),
		m("match", "", "inputPerM", 1.0, "outputPerM", 1.0),
		nil, "junk",
		m("match", "x", "inputPerM", "1", "outputPerM", 1.0),
		m("match", "/(/", "inputPerM", 1.0, "outputPerM", 1.0),
	}, nil, nil)
	if len(tbl.Models) != 1 || len(tbl.Warnings) != 5 || tbl.Warnings[0] != `bundled: models[1] skipped (missing "match")` ||
		tbl.Warnings[3] != "bundled: models[4] skipped (inputPerM/outputPerM must be numbers)" {
		t.Fatalf("%q", tbl.Warnings)
	}
	// The entry's own "source" is hidden in the view (pricing.js redefines it as non-enumerable).
	if !reflect.DeepEqual(tbl.ModelsView(), []any{map[string]any{"match": "ok", "inputPerM": 1.0, "outputPerM": 1.0}}) || tbl.Models[0].Source != "bundled" {
		t.Fatalf("%v", tbl.ModelsView())
	}
	dir := t.TempDir()
	o := writeJSON(t, dir, "o.json", map[string]any{"models": map[string]any{}})
	if w := Load("", o).Warnings; len(w) != 1 || w[0] != `override: "models" must be an array` {
		t.Fatal(w)
	}
}

func TestCacheWrite1h(t *testing.T) {
	tbl := tableFrom(t, []any{
		m("match", "anth", "inputPerM", 3.0, "outputPerM", 15.0, "cacheWritePerM", 3.75),
		m("match", "plain", "inputPerM", 2.0, "outputPerM", 1.0),
		m("match", "own", "inputPerM", 2.0, "outputPerM", 1.0, "cacheWritePerM", 2.5, "cacheWrite1hPerM", 7.0),
	}, nil, nil)
	tk := &event.Tokens{CacheWrite: 1e6, CacheWrite1h: 4e5}
	for model, want := range map[string]float64{"anth": 0.6*3.75 + 0.4*6, "plain": 2, "own": 0.6*2.5 + 0.4*7} {
		if got := *PriceUsage(tbl, Usage{Model: model, Tokens: tk}).ApiEquivalentUsd; math.Abs(got-want) > 1e-12 {
			t.Errorf("%s %v want %v", model, got, want)
		}
	}
}

type parityRow struct {
	Model    string   `json:"model"`
	Provider string   `json:"provider"`
	Entry    int      `json:"entry"`
	Billing  string   `json:"billing"`
	Api      *float64 `json:"api"`
	Billed   *float64 `json:"billed"`
	Basis    string   `json:"basis"`
	Window   *float64 `json:"window"`
}

// TestParityWithJS replays pricing.js verdicts over the bundled table (windows are checked in ctxwin's tests).
func TestParityWithJS(t *testing.T) {
	raw, err := os.ReadFile("testdata/parity.json")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Tokens       event.Tokens   `json:"tokens"`
		ReportedCost float64        `json:"reportedCost"`
		Models       []any          `json:"models"`
		Providers    map[string]any `json:"providers"`
		Rows         []parityRow    `json:"rows"`
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	table := Load(bundledPath, "")
	if !reflect.DeepEqual(table.ModelsView(), data.Models) {
		t.Error("models view differs from table.models")
	}
	if !reflect.DeepEqual(table.Providers, data.Providers) {
		t.Error("providers differ")
	}
	for _, r := range data.Rows {
		e := MatchModel(table, r.Model, r.Provider)
		idx := -1
		for i, x := range table.Models {
			if x == e {
				idx = i
			}
		}
		p := PriceUsage(table, Usage{Model: r.Model, Provider: r.Provider, Tokens: &data.Tokens, ReportedCost: &data.ReportedCost})
		if idx != r.Entry || BillingOf(table, r.Provider) != r.Billing || p.Basis != r.Basis || !eqp(p.ApiEquivalentUsd, r.Api) || !eqp(p.BilledUsd, r.Billed) {
			t.Errorf("%s/%s: entry %d (want %d) %+v want %+v", r.Model, r.Provider, idx, r.Entry, p, r)
		}
	}
}

func eqp(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
