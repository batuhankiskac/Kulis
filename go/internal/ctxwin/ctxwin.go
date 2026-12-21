// Package ctxwin is the model context-window table (tokens): bundled JSON plus a hand-edited user override. Port of
// src/core/context.js:
//   - user entries come BEFORE bundled ones, first match wins; Kulis only READS the override;
//   - Lookup returns nil for unknown models (callers then show tokens without a percentage; never guess);
//   - never panics on bad input: problems become warnings; a missing override file is silent;
//   - entry shape {match, provider?, window: positive finite number}; matching reuses pricing.CompileMatcher.
package ctxwin

import (
	"fmt"
	"math"
	"regexp"
	"strings"

	"kulis/internal/pricing"
)

// Entry is one prepared context-window entry.
type Entry struct {
	Match    string
	Window   float64
	Source   string // "user" | "bundled"
	Provider any    // the entry's provider field as given (nil + HasProv false = absent)
	HasProv  bool

	re        pricing.Matcher
	providers []string
}

// Table is a loaded context-window table (loadContext + createContextTable).
type Table struct {
	Entries  []*Entry
	Warnings []string
}

func prepare(list any, present bool, source string, warnings *[]string) []*Entry {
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
		w, ok := e["window"].(float64)
		if !ok || math.IsNaN(w) || math.IsInf(w, 0) || w <= 0 {
			*warnings = append(*warnings, fmt.Sprintf(`%s: models[%d] skipped ("window" must be a positive number)`, source, i))
			continue
		}
		re, err := pricing.CompileMatcher(match)
		if err != nil {
			*warnings = append(*warnings, fmt.Sprintf(`%s: models[%d] skipped (%s)`, source, i, err.Error()))
			continue
		}
		en := &Entry{Match: match, Window: w, Source: source, re: re, providers: pricing.ProvidersOf(e)}
		if p, ok := e["provider"]; ok {
			en.Provider, en.HasProv = p, true
		}
		out = append(out, en)
	}
	return out
}

// Load reads the bundled table and the optional user override ("" = path not given).
func Load(bundledPath, overridePath string) *Table {
	warnings := []string{}
	var bundled, override map[string]any
	if bundledPath != "" {
		v, msg, _ := pricing.ReadJSONFile(bundledPath)
		if msg != "" {
			warnings = append(warnings, "bundled context unreadable: "+msg)
		} else if m, ok := v.(map[string]any); ok {
			bundled = m
		} else {
			warnings = append(warnings, "bundled context is not an object")
		}
	}
	if overridePath != "" {
		v, msg, enoent := pricing.ReadJSONFile(overridePath)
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
	om, op := override["models"]
	bm, bp := bundled["models"]
	return &Table{Entries: append(prepare(om, op, "user", &warnings), prepare(bm, bp, "bundled", &warnings)...), Warnings: warnings}
}

// A vendor-routed id (`anthropic/claude-opus-4-8`, `us.anthropic.claude-sonnet-4-5-...-v1:0`,
// `vertex_ai/claude-3-5-sonnet@20240620`) is the bare model behind a prefix.
var (
	vendorPrefix = regexp.MustCompile(`^(?:[A-Za-z]{2,6}\.)?[Aa][Nn][Tt][Hh][Rr][Oo][Pp][Ii][Cc]\.`)
	atSuffix     = regexp.MustCompile(`@[^@]*$`)
)

// Lookup is the window in tokens for model (+ optional provider), or nil when unknown.
func (t *Table) Lookup(model, provider string) *float64 {
	if t == nil || model == "" {
		return nil
	}
	p := pricing.Norm(provider)
	bare := model[strings.LastIndex(model, "/")+1:]
	bare = vendorPrefix.ReplaceAllLiteralString(bare, "")
	bare = atSuffix.ReplaceAllLiteralString(bare, "")
	ids := []string{model}
	if bare != "" && bare != model {
		ids = append(ids, bare)
	}
	for _, id := range ids {
		for _, e := range t.Entries {
			if e.providers != nil && p != "" && !has(e.providers, p) {
				continue
			}
			if e.re.Test(id) {
				w := e.Window
				return &w
			}
		}
	}
	return nil
}

func has(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Describe is the JSON view {entries:[{match, window, source, provider?}], warnings:[...]}.
func (t *Table) Describe() map[string]any {
	entries := make([]any, 0, len(t.Entries))
	for _, e := range t.Entries {
		m := map[string]any{"match": e.Match, "window": e.Window, "source": e.Source}
		if e.HasProv {
			m["provider"] = e.Provider
		}
		entries = append(entries, m)
	}
	return map[string]any{"entries": entries, "warnings": append([]any{}, toAny(t.Warnings)...)}
}

func toAny(s []string) []any {
	out := make([]any, len(s))
	for i, x := range s {
		out[i] = x
	}
	return out
}
