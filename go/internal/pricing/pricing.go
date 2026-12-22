// Package pricing is the API-equivalent cost engine. Port of src/core/pricing.js; see that file's header for the
// invariants:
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
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/perf"

	"kulis/internal/safe"
)

func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', 0x0B, '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// Norm is (typeof s === 'string' ? s.trim().toLowerCase() : ”).
func Norm(s string) string { return strings.ToLower(strings.TrimFunc(s, isJSSpace)) }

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
	Match            string
	InputPerM        float64
	OutputPerM       float64
	CacheReadPerM    *float64 // any JSON number as given (rate() checks happen at use)
	CacheWritePerM   *float64
	CacheWrite1hPerM *float64
	Source           string // "override" | "bundled" (non-enumerable in JS: not in the view)

	raw       map[string]any // the entry as loaded, for the /api/pricing view
	re        Matcher
	providers []string // nil = any provider
}

// Table is a loaded pricing table.
type Table struct {
	Updated         any            // bundled.updated ?? null
	OverrideUpdated any            // override.updated ?? null
	Providers       map[string]any // norm(id) -> provider object
	Models          []*Entry
	Warnings        []string
}

// ModelsView is table.models as JSON.stringify sends it: each entry's own fields as loaded, without the fields that
// pricing.js redefines as non-enumerable (_re, _providers, source).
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

type readErr struct {
	msg    string
	enoent bool
}

// readJSON mirrors pricing.js readJson: regular file only, <= 4 MiB, a UTF-8 BOM tolerated.
func readJSON(p string) (any, *readErr) {
	st, err := os.Stat(p)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, &readErr{fmt.Sprintf("ENOENT: no such file or directory, stat '%s'", p), true}
		}
		return nil, &readErr{msg: err.Error()}
	}
	if !safe.IsRegular(st) {
		return nil, &readErr{msg: "not a regular file"}
	}
	if st.Size() > 4*1024*1024 {
		return nil, &readErr{msg: "file too large"}
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, &readErr{msg: err.Error()}
	}
	b = bytes.TrimPrefix(b, []byte("\xEF\xBB\xBF"))
	var v any
	if err := jsx.ParseJSON(b, &v); err != nil {
		return nil, &readErr{msg: err.Error()}
	}
	return v, nil
}

// ReadJSONFile is the shared loader (also used by ctxwin). ENOENT is reported separately.
func ReadJSONFile(p string) (v any, errMsg string, enoent bool) {
	v, e := readJSON(p)
	if e != nil {
		return nil, e.msg, e.enoent
	}
	return v, "", false
}

func num(v any) (float64, bool) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func numPtr(v any) *float64 {
	if f, ok := num(v); ok {
		return &f
	}
	return nil
}

// ProvidersOf is [].concat(e.provider).map(norm), or nil when the key is absent.
func ProvidersOf(e map[string]any) []string {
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

func prepareEntries(list any, present bool, source string, warnings *[]string) []*Entry {
	var out []*Entry
	if !present {
		return out
	}
	arr, ok := list.([]any)
	if !ok {
		*warnings = append(*warnings, source+`: "models" must be an array`)
		return out
	}
	for i, x := range arr {
		e, _ := x.(map[string]any)
		match, _ := e["match"].(string)
		if e == nil || match == "" {
			*warnings = append(*warnings, fmt.Sprintf(`%s: models[%d] skipped (missing "match")`, source, i))
			continue
		}
		in, ok1 := num(e["inputPerM"])
		outP, ok2 := num(e["outputPerM"])
		if !ok1 || !ok2 {
			*warnings = append(*warnings, fmt.Sprintf(`%s: models[%d] skipped (inputPerM/outputPerM must be numbers)`, source, i))
			continue
		}
		re, err := CompileMatcher(match)
		if err != nil {
			*warnings = append(*warnings, fmt.Sprintf(`%s: models[%d] skipped (%s)`, source, i, err.Error()))
			continue
		}
		out = append(out, &Entry{
			Match: match, InputPerM: in, OutputPerM: outP,
			CacheReadPerM: numPtr(e["cacheReadPerM"]), CacheWritePerM: numPtr(e["cacheWritePerM"]), CacheWrite1hPerM: numPtr(e["cacheWrite1hPerM"]),
			Source: source, raw: e, re: re, providers: ProvidersOf(e),
		})
	}
	return out
}

// Load is loadPricing({bundledPath, overridePath}): the bundled table with the optional user override merged ahead
// of it. "" means the path is not given. A missing override file is silent; a bad one is ignored with a warning.
func Load(bundledPath, overridePath string) *Table {
	warnings := []string{}
	var bundled map[string]any
	if bundledPath != "" {
		v, msg, _ := ReadJSONFile(bundledPath)
		switch {
		case msg != "":
			warnings = append(warnings, "bundled pricing unreadable: "+msg)
		case v != nil && isObject(v):
			bundled, _ = v.(map[string]any) // an array is an object in JS but carries no fields
		default:
			warnings = append(warnings, "bundled pricing is not an object")
		}
	}
	var override map[string]any
	if overridePath != "" {
		v, msg, enoent := ReadJSONFile(overridePath)
		if msg != "" {
			if !enoent {
				warnings = append(warnings, "override ignored: "+msg)
			}
		} else if m, ok := v.(map[string]any); ok {
			override = m
		} else {
			warnings = append(warnings, "override ignored: not a JSON object")
		}
	}
	providers := map[string]any{}
	for _, src := range []any{bundled["providers"], override["providers"]} {
		for id, v := range objectEntries(src) {
			if v != nil && isObject(v) {
				providers[Norm(id)] = copyObject(v)
			}
		}
	}
	om, op := override["models"]
	bm, bp := bundled["models"]
	models := append(prepareEntries(om, op, "override", &warnings), prepareEntries(bm, bp, "bundled", &warnings)...)
	return &Table{Updated: bundled["updated"], OverrideUpdated: override["updated"], Providers: providers, Models: models, Warnings: warnings}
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

// MatchModel is the first matching entry (override first) or nil. An entry with providers must include provider
// when one is given.
func MatchModel(t *Table, model, provider string) *Entry {
	if t == nil || model == "" {
		return nil
	}
	return matchIn(t.Models, model, provider)
}

func matchIn(models []*Entry, model, provider string) *Entry {
	p := Norm(provider)
	for _, e := range models {
		if e.providers != nil && p != "" && !contains(e.providers, p) {
			continue
		}
		if e.re.Test(model) {
			return e
		}
	}
	return nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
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

// View is the JSON shape of a Price.
func (p Price) View() map[string]any {
	m := map[string]any{"apiEquivalentUsd": fp(p.ApiEquivalentUsd), "billedUsd": fp(p.BilledUsd), "basis": p.Basis}
	if p.Source != "" {
		m["source"] = p.Source
	}
	return m
}

func fp(v *float64) any {
	if v == nil {
		return nil
	}
	return *v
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

func ptr(v float64) *float64 { return &v }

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
		return Price{ApiEquivalentUsd: api, BilledUsd: ptr(0), Basis: basis}
	}
	if billing == "paid" && u.ReportedCost != nil && !math.IsNaN(*u.ReportedCost) && !math.IsInf(*u.ReportedCost, 0) && *u.ReportedCost >= 0 {
		return Price{ApiEquivalentUsd: api, BilledUsd: ptr(*u.ReportedCost), Basis: "billed"}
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
		e.CacheReadPerM = ptr(*r.CacheRead)
	}
	if r.CacheWrite != nil && okRate(*r.CacheWrite) {
		e.CacheWritePerM = ptr(*r.CacheWrite)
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
		cr = ptr(*e.CacheReadPerM)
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
