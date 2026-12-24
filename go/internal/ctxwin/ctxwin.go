// Package ctxwin is the model context-window table (tokens): bundled JSON plus a hand-edited user override.
//
//   - user entries come BEFORE bundled ones, first match wins; Kulis only READS the override;
//   - Lookup returns nil for unknown models (callers then show tokens without a percentage; never guess);
//   - never panics on bad input: problems become warnings; a missing override file is silent;
//   - entry shape {match, provider?, window: positive finite number}; read and matched by pricing.Layers, Entries and Rule.
package ctxwin

import (
	"regexp"
	"strings"

	"kulis/internal/jsx"
	"kulis/internal/pricing"
)

// Entry is one prepared context-window entry; its Source is "user" or "bundled".
type Entry struct {
	pricing.Rule
	Window float64

	raw map[string]any // the entry as given
}

// Table is a loaded context-window table (loadContext + createContextTable).
type Table struct {
	Entries  []*Entry
	Warnings []string
}

// Load reads the bundled table and the optional user override ("" = path not given).
func Load(bundledPath, overridePath string) *Table {
	l := pricing.ReadLayers("context", bundledPath, overridePath)
	entries := pricing.Entries(l, "user", func(r pricing.Rule, e map[string]any) (*Entry, string) {
		w, ok := jsx.Finite(e["window"])
		if !ok || w <= 0 {
			return nil, `"window" must be a positive number`
		}
		return &Entry{Rule: r, Window: w, raw: e}, ""
	})
	return &Table{Entries: entries, Warnings: l.Warnings}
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
			if e.Fits(id, p) {
				w := e.Window
				return &w
			}
		}
	}
	return nil
}

// Describe is the JSON view {entries:[{match, window, source, provider?}], warnings:[...]}.
func (t *Table) Describe() map[string]any {
	entries := make([]any, 0, len(t.Entries))
	for _, e := range t.Entries {
		m := map[string]any{"match": e.Match, "window": e.Window, "source": e.Source}
		if p, ok := e.raw["provider"]; ok {
			m["provider"] = p
		}
		entries = append(entries, m)
	}
	return map[string]any{"entries": entries, "warnings": toAny(t.Warnings)}
}

func toAny(s []string) []any {
	out := make([]any, len(s))
	for i, x := range s {
		out[i] = x
	}
	return out
}
