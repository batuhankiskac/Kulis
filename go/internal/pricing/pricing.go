// Package pricing is the API-equivalent cost engine. Invariants:
//   - costs are NOTIONAL unless basis == "billed" (a paid provider reported the cost itself); free providers always
//     have BilledUsd == 0 while still showing an ApiEquivalentUsd;
//   - unknown models are "unpriced" with ApiEquivalentUsd == nil, never 0;
//   - first matching model entry wins; user override entries come before bundled ones;
//   - tokens.in EXCLUDES cache read/write tokens;
//   - an optional fallback (OpenRouter public prices) is consulted only when no table entry matched; its result is
//     stamped Source "openrouter" and such models are not listed by UnpricedModels.
//
// No network; never panics on bad user input: problems become Table.Warnings.
package pricing

import (
	"errors"
	"fmt"
	"io/fs"
	"math"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/perf"
	"kulis/internal/safe"
)

// Norm is (typeof s === 'string' ? s.trim().toLowerCase() : ”).
func Norm(s string) string { return strings.ToLower(jsx.Trim(s)) }

// normAny is norm() over a JSON value (non-strings become "").
func normAny(v any) string {
	if s, ok := v.(string); ok {
		return Norm(s)
	}
	return ""
}

// Matcher is a compiled entry `match` (RegExp.test).
type Matcher interface{ Test(s string) bool }

type goRe struct{ re *regexp.Regexp }

func (g goRe) Test(s string) bool { return g.re.MatchString(s) }

// GlobToRegExp compiles a case-insensitive, anchored glob (* = any run, ? = one char).
func GlobToRegExp(glob string) Matcher {
	var b strings.Builder
	b.WriteString(`(?i)^`)
	for _, r := range glob {
		switch r {
		case '*':
			b.WriteString(`.*`)
		case '?':
			b.WriteString(`.`)
		default:
			b.WriteString(regexp.QuoteMeta(string(r)))
		}
	}
	b.WriteString(`$`)
	return goRe{regexp.MustCompile(b.String())}
}

// CompileMatcher compiles an entry's `match`: "/re/flags" is a JS regex (default flag i), anything else a glob.
// An invalid regex is an error (the JS RegExp constructor throws).
func CompileMatcher(match string) (m Matcher, err error) {
	if jsx.Len(match) > 2 && match[0] == '/' && strings.LastIndex(match, "/") > 0 {
		end := strings.LastIndex(match, "/")
		flags := strings.NewReplacer("g", "", "y", "").Replace(match[end+1:])
		seen := map[rune]bool{}
		for _, f := range flags {
			if !strings.ContainsRune("dimsuv", f) || seen[f] {
				return nil, fmt.Errorf("Invalid flags supplied to RegExp constructor '%s'", flags)
			}
			seen[f] = true
		}
		if flags == "" {
			flags = "i"
		}
		defer func() {
			if r := recover(); r != nil {
				m, err = nil, fmt.Errorf("Invalid regular expression: %s: %v", match, r)
			}
		}()
		return jsx.MustRe(match[1:end], flags), nil
	}
	return GlobToRegExp(match), nil
}

// Entry is one prepared model entry.
type Entry struct {
	Rule
	InputPerM        float64
	OutputPerM       float64
	CacheReadPerM    *float64 // any JSON number as given (rate() checks happen at use)
	CacheWritePerM   *float64
	CacheWrite1hPerM *float64

	raw map[string]any // the entry as loaded, for the /api/pricing view
}

// Table is a loaded pricing table.
type Table struct {
	Updated   any            // bundled.updated ?? null
	Providers map[string]any // norm(id) -> provider object
	Models    []*Entry
	Warnings  []string
}

// ModelsView is table.models as JSON.stringify sends it: each entry's own fields as loaded, without the fields that
// the original JS code defined as non-enumerable (_re, _providers, source).
func (t *Table) ModelsView() []any {
	out := make([]any, 0, len(t.Models))
	for _, e := range t.Models {
		m := make(map[string]any, len(e.raw))
		for k, v := range e.raw {
			if k == "_re" || k == "_providers" || k == "source" {
				continue
			}
			m[k] = v
		}
		out = append(out, m)
	}
	return out
}

// maxFileBytes is the size limit of the pricing and context files.
const maxFileBytes = 4 * 1024 * 1024

func readJSONFile(p string) (v any, err error) {
	b, err := safe.ReadConfigFile(p, maxFileBytes, true)
	if err == nil {
		err = jsx.ParseJSON(b, &v)
	}
	if err != nil {
		return nil, err
	}
	return v, nil
}

// Layers is a JSON table that comes with Kulis (Bundled) and the user's own file of the same shape (Override), whose
// entries come first. The context windows (ctxwin) are read the same way.
type Layers struct {
	Bundled, Override map[string]any
	Warnings          []string
}

// ReadLayers reads both files; "" = path not given. what names the table in the warnings. A missing override file is
// silent; a bad one is ignored with a warning.
func ReadLayers(what, bundledPath, overridePath string) *Layers {
	l := &Layers{Warnings: []string{}}
	if bundledPath != "" {
		v, err := readJSONFile(bundledPath)
		m, ok := v.(map[string]any)
		switch {
		case err != nil:
			l.warn("bundled " + what + " unreadable: " + err.Error())
		case !ok:
			l.warn("bundled " + what + " is not an object")
		}
		l.Bundled = m
	}
	if overridePath != "" {
		v, err := readJSONFile(overridePath)
		m, ok := v.(map[string]any)
		switch {
		case errors.Is(err, fs.ErrNotExist):
		case err != nil:
			l.warn("override ignored: " + err.Error())
		case !ok:
			l.warn("override ignored: not a JSON object")
		}
		l.Override = m
	}
	return l
}

func (l *Layers) warn(msg string) { l.Warnings = append(l.Warnings, msg) }

// Rule is what the entries of both tables share: the models and providers one is for.
type Rule struct {
	Match  string
	Source string // "bundled", or the table's name for the user's file

	re        Matcher
	providers []string // nil = any provider
}

// Fits reports whether the entry is for model. An entry with providers must include provider (a Norm value) when one
// is given.
func (r *Rule) Fits(model, provider string) bool {
	if r.providers != nil && provider != "" && !slices.Contains(r.providers, provider) {
		return false
	}
	return r.re.Test(model)
}

// Entries reads the "models" lists of both files, the user's first, under the source name override. parse makes one
// entry, or says what is wrong with it; a bad entry is skipped with a warning.
func Entries[E any](l *Layers, override string, parse func(r Rule, e map[string]any) (entry *E, problem string)) []*E {
	var out []*E
	for _, f := range []struct {
		source string
		top    map[string]any
	}{{override, l.Override}, {"bundled", l.Bundled}} {
		list, present := f.top["models"]
		arr, ok := list.([]any)
		if present && !ok {
			l.warn(f.source + `: "models" must be an array`)
		}
		for i, x := range arr {
			e, _ := x.(map[string]any)
			match, _ := e["match"].(string)
			var entry *E
			problem := `missing "match"`
			if match != "" {
				re, err := CompileMatcher(match)
				entry, problem = parse(Rule{Match: match, Source: f.source, re: re, providers: providersOf(e)}, e)
				if problem == "" && err != nil {
					problem = err.Error()
				}
			}
			if problem != "" {
				l.warn(fmt.Sprintf(`%s: models[%d] skipped (%s)`, f.source, i, problem))
				continue
			}
			out = append(out, entry)
		}
	}
	return out
}

func numPtr(v any) *float64 {
	if f, ok := jsx.Finite(v); ok {
		return &f
	}
	return nil
}

// providersOf is [].concat(e.provider).map(norm), or nil when the key is absent.
func providersOf(e map[string]any) []string {
	v, ok := e["provider"]
	if !ok {
		return nil
	}
	if arr, ok := v.([]any); ok {
		out := make([]string, len(arr))
		for i, x := range arr {
			out[i] = normAny(x)
		}
		return out
	}
	return []string{normAny(v)}
}

// Load is loadPricing({bundledPath, overridePath}): the bundled table with the optional user override merged ahead
// of it.
func Load(bundledPath, overridePath string) *Table {
	l := ReadLayers("pricing", bundledPath, overridePath)
	providers := map[string]any{}
	for _, src := range []any{l.Bundled["providers"], l.Override["providers"]} {
		for id, v := range objectEntries(src) {
			if v != nil && isObject(v) {
				providers[Norm(id)] = copyObject(v)
			}
		}
	}
	models := Entries(l, "override", func(r Rule, e map[string]any) (*Entry, string) {
		in, ok1 := jsx.Finite(e["inputPerM"])
		out, ok2 := jsx.Finite(e["outputPerM"])
		if !ok1 || !ok2 {
			return nil, "inputPerM/outputPerM must be numbers"
		}
		return &Entry{Rule: r, InputPerM: in, OutputPerM: out,
			CacheReadPerM: numPtr(e["cacheReadPerM"]), CacheWritePerM: numPtr(e["cacheWritePerM"]), CacheWrite1hPerM: numPtr(e["cacheWrite1hPerM"]),
			raw: e}, ""
	})
	return &Table{Updated: l.Bundled["updated"], Providers: providers, Models: models, Warnings: l.Warnings}
}

func isObject(v any) bool {
	switch v.(type) {
	case map[string]any, []any:
		return true
	}
	return false
}

// objectEntries is Object.entries for a JSON value (arrays give their indexes; primitives nothing).
func objectEntries(v any) map[string]any {
	switch x := v.(type) {
	case map[string]any:
		return x
	case []any:
		m := make(map[string]any, len(x))
		for i, e := range x {
			m[fmt.Sprint(i)] = e
		}
		return m
	}
	return nil
}

func copyObject(v any) map[string]any {
	src := objectEntries(v)
	out := make(map[string]any, len(src))
	for k, x := range src {
		out[k] = x
	}
	return out
}

// MatchModel is the first matching entry (override first) or nil.
func MatchModel(t *Table, model, provider string) *Entry {
	if t == nil || model == "" {
		return nil
	}
	p := Norm(provider)
	for _, e := range t.Models {
		if e.Fits(model, p) {
			return e
		}
	}
	return nil
}

// BillingOf is the provider's billing class: paid, free, subscription or unknown.
func BillingOf(t *Table, provider string) string {
	if t == nil {
		return "unknown"
	}
	pm, _ := t.Providers[Norm(provider)].(map[string]any)
	b, _ := pm["billing"].(string)
	if b == "paid" || b == "free" || b == "subscription" {
		return b
	}
	return "unknown"
}

// Usage is one priced record.
type Usage struct {
	Key          string // "" = no key (keyless records are summed, not deduped)
	Model        string
	Provider     string // "" = null
	Tokens       *event.Tokens
	ReportedCost *float64
}

// Price is a pricing verdict.
type Price struct {
	ApiEquivalentUsd *float64
	BilledUsd        *float64
	Basis            string // billed | notional | unpriced
	Source           string // "" or "openrouter"
}

func n(v float64) float64 {
	if !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0 {
		return v
	}
	return 0
}

// rate is a usable per-M price (finite, >= 0) or nil.
func rate(v *float64) *float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v < 0 {
		return nil
	}
	return v
}

func or(v *float64, d float64) float64 {
	if v != nil {
		return *v
	}
	return d
}

func priceWith(entry *Entry, billing string, u Usage) Price {
	var api *float64
	if entry != nil {
		var t event.Tokens
		if u.Tokens != nil {
			t = *u.Tokens
		}
		inP := entry.InputPerM
		cw := n(float64(t.CacheWrite))
		cw1h := math.Min(cw, n(float64(t.CacheWrite1h)))
		w1h := inP
		if rate(entry.CacheWritePerM) != nil {
			w1h = float64(2 * inP)
		}
		v := (float64(n(float64(t.In))*inP) + float64(n(float64(t.Out))*entry.OutputPerM) + float64(n(float64(t.CacheRead))*or(rate(entry.CacheReadPerM), inP)) + float64((cw-cw1h)*or(rate(entry.CacheWritePerM), inP)) + float64(cw1h*or(rate(entry.CacheWrite1hPerM), w1h))) / 1e6
		api = &v
	}
	if billing == "free" {
		basis := "unpriced"
		if entry != nil {
			basis = "notional"
		}
		return Price{ApiEquivalentUsd: api, BilledUsd: jsx.Ptr[float64](0), Basis: basis}
	}
	if billing == "paid" && u.ReportedCost != nil && !math.IsNaN(*u.ReportedCost) && !math.IsInf(*u.ReportedCost, 0) && *u.ReportedCost >= 0 {
		return Price{ApiEquivalentUsd: api, BilledUsd: jsx.Ptr(*u.ReportedCost), Basis: "billed"}
	}
	if entry == nil {
		return Price{Basis: "unpriced"}
	}
	return Price{ApiEquivalentUsd: api, Basis: "notional"}
}

// PriceUsage prices one record against the table.
func PriceUsage(t *Table, u Usage) Price {
	return priceWith(MatchModel(t, u.Model, u.Provider), BillingOf(t, u.Provider), u)
}

// FallbackPrice is a fallback (OpenRouter) price per 1M tokens.
type FallbackPrice struct {
	In, Out               float64
	CacheRead, CacheWrite *float64
}

// Fallback looks up a price for a model no table entry matched; nil = none.
type Fallback func(model, provider string) *FallbackPrice

type unpriced struct {
	model    string
	provider string // "" = null
	perKey   map[string]float64
	anon     float64
}

// Pricer remembers which models could not be priced (replace-by-key semantics). Safe for concurrent use.
type Pricer struct {
	mu       sync.Mutex
	table    *Table
	fb       Fallback
	unpriced map[string]*unpriced
	order    []string // insertion order of unpriced ids (JS Map order)
	keyOwner map[string]string
}

// NewPricer is createPricer(table, {fallback}); fb may be nil.
func NewPricer(t *Table, fb Fallback) *Pricer {
	return &Pricer{table: t, fb: fb, unpriced: map[string]*unpriced{}, keyOwner: map[string]string{}}
}

func okRate(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 }

// fallbackEntry is the fallback price in matchModel's shape, or nil. Never panics.
func (p *Pricer) fallbackEntry(model, provider string) (e *Entry) {
	if p.fb == nil || model == "" {
		return nil
	}
	defer func() {
		if recover() != nil {
			e = nil
		}
	}()
	r := p.fb(model, provider)
	if r == nil || !okRate(r.In) || !okRate(r.Out) {
		return nil
	}
	e = &Entry{InputPerM: r.In, OutputPerM: r.Out}
	if r.CacheRead != nil && okRate(*r.CacheRead) {
		e.CacheReadPerM = jsx.Ptr(*r.CacheRead)
	}
	if r.CacheWrite != nil && okRate(*r.CacheWrite) {
		e.CacheWritePerM = jsx.Ptr(*r.CacheWrite)
	}
	return e
}

func (p *Pricer) forgetKey(key string) {
	owner, ok := p.keyOwner[key]
	if !ok {
		return
	}
	delete(p.keyOwner, key)
	u := p.unpriced[owner]
	if u == nil {
		return
	}
	delete(u.perKey, key)
	if len(u.perKey) == 0 && u.anon == 0 {
		delete(p.unpriced, owner)
		for i, id := range p.order {
			if id == owner {
				p.order = append(p.order[:i], p.order[i+1:]...)
				break
			}
		}
	}
}

// Forget drops the usage records that match from the list of unpriced models.
func (p *Pricer) Forget(match func(key string) bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for key := range p.keyOwner {
		if match(key) {
			p.forgetKey(key)
		}
	}
}

// Price prices a record and updates the unpriced-model tracking.
func (p *Pricer) Price(u Usage) Price {
	p.mu.Lock()
	defer p.mu.Unlock()
	res := PriceUsage(p.table, u)
	if res.Basis == "unpriced" && MatchModel(p.table, u.Model, u.Provider) == nil {
		if fe := p.fallbackEntry(u.Model, u.Provider); fe != nil {
			res = priceWith(fe, BillingOf(p.table, u.Provider), u)
			res.Source = "openrouter"
		}
	}
	if u.Key != "" {
		p.forgetKey(u.Key)
	}
	if res.Basis == "unpriced" {
		model := u.Model
		if model == "" {
			model = "(unknown)"
		}
		provLabel := u.Provider
		if provLabel == "" {
			provLabel = "null"
		}
		id := model + "\x00" + provLabel
		x := p.unpriced[id]
		if x == nil {
			x = &unpriced{model: model, provider: u.Provider, perKey: map[string]float64{}}
			p.unpriced[id] = x
			p.order = append(p.order, id)
		}
		var t event.Tokens
		if u.Tokens != nil {
			t = *u.Tokens
		}
		total := n(float64(t.In)) + n(float64(t.Out)) + n(float64(t.CacheRead)) + n(float64(t.CacheWrite))
		if u.Key != "" {
			x.perKey[u.Key] = total
			p.keyOwner[u.Key] = id
		} else {
			x.anon += total
		}
	}
	return res
}

// Rates are the matched entry's per-M input and cache-read list prices (nil field when the entry omits it; no
// fallback to input here), or nil for an unmatched model. Same first-match/provider rules as Price.
func (p *Pricer) Rates(model, provider string) *perf.Rates {
	e := MatchModel(p.table, model, provider)
	if e == nil {
		e = p.fallbackEntry(model, provider)
	}
	if e == nil {
		return nil
	}
	in := e.InputPerM
	var cr *float64
	if e.CacheReadPerM != nil {
		cr = jsx.Ptr(*e.CacheReadPerM)
	}
	return &perf.Rates{InputPerM: &in, CacheReadPerM: cr}
}

// UnpricedModel is one row of UnpricedModels.
type UnpricedModel struct {
	Model    string
	Provider string // "" = null
	Tokens   float64
}

// UnpricedList is unpricedModels() as Go values, most tokens first (stable for ties, in first-seen order).
func (p *Pricer) UnpricedList() []UnpricedModel {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]UnpricedModel, 0, len(p.order))
	for _, id := range p.order {
		u := p.unpriced[id]
		total := u.anon
		for _, v := range u.perKey {
			total += v
		}
		out = append(out, UnpricedModel{u.model, u.provider, total})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Tokens > out[j].Tokens })
	return out
}

// UnpricedModels is the JSON view: [{model, provider (null or string), tokens}].
func (p *Pricer) UnpricedModels() []any {
	list := p.UnpricedList()
	out := make([]any, len(list))
	for i, u := range list {
		var prov any
		if u.Provider != "" {
			prov = u.Provider
		}
		out[i] = map[string]any{"model": u.Model, "provider": prov, "tokens": u.Tokens}
	}
	return out
}
