// Package hotspots: aggregates per-file edit activity of one project's sessions
// into ranked hot files.
//
// Invariants:
//   - Aggregation is keyed by RAW path (cut to 2000 UTF-16 units); Shorten is applied only to the output row.
//   - Conflicts count rows where either endpoint is one of the given session ids, once per row per path.
//   - Inputs are never mutated; output is sorted edits desc, lastTs desc (missing last), path asc and capped at
//     maxFiles.
package hotspots

import (
	"math"
	"slices"
	"sort"
	"strings"

	"kulis/internal/insights"
	"kulis/internal/jsx"
)

const (
	maxPathLen = 2000
	maxFiles   = 120
)

type Session struct {
	ID      string
	Harness string
	Files   []insights.FileEdit
}

type Options struct {
	Sessions  []Session
	Conflicts []insights.Conflict   // e.g. ins.RawConflicts(now)
	Shorten   func(p string) string // default: identity
	Unnamed   func(p string) bool   // a file (raw path) that totalFiles counts and files does not list. Default: none
}

// Build returns {files: [{path, edits, sessions, conflicts, firstTs, lastTs, harnesses}], totalFiles,
// truncated}; truncated means that more than the cap could be listed. firstTs/lastTs are nil when no valid timestamp was seen.
func Build(o Options) map[string]any { return build(o, maxFiles) }

func build(o Options, limit int) map[string]any {
	harnessOf := map[string]string{}
	unnamed := map[string]bool{}
	var lists []insights.SessionFiles
	for _, s := range o.Sessions {
		if _, dup := harnessOf[s.ID]; s.ID == "" || dup {
			continue
		}
		harnessOf[s.ID] = strings.TrimSpace(s.Harness)
		files := slices.Clone(s.Files)
		for i := range files {
			raw := files[i].Path
			files[i].Path = jsx.Head(raw, maxPathLen)
			if o.Unnamed != nil && o.Unnamed(raw) {
				unnamed[files[i].Path] = true
			}
		}
		lists = append(lists, insights.SessionFiles{Sid: s.ID, Files: files})
	}

	conflictCounts := map[string]int{}
	for _, c := range o.Conflicts {
		_, a := harnessOf[c.A]
		_, b := harnessOf[c.B]
		if c.Path != "" && (a || b) {
			conflictCounts[jsx.Head(c.Path, maxPathLen)]++
		}
	}

	type row struct {
		*insights.MergedFile
		shown string
	}
	rows := []row{}
	merged := insights.MergeFiles(lists)
	for _, m := range merged {
		if unnamed[m.Path] {
			continue
		}
		rows = append(rows, row{m, shorten(o.Shorten, m.Path)})
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.Edits != b.Edits {
			return a.Edits > b.Edits
		}
		if aNone, bNone := math.IsNaN(a.LastTs), math.IsNaN(b.LastTs); aNone != bNone {
			return bNone
		} else if !aNone && a.LastTs != b.LastTs {
			return a.LastTs > b.LastTs
		}
		if a.shown != b.shown {
			return a.shown < b.shown
		}
		return a.Path < b.Path
	})
	files := []any{}
	for _, x := range rows[:min(len(rows), limit)] {
		var names []string
		for sid := range x.BySession {
			if h := harnessOf[sid]; h != "" {
				names = append(names, h)
			}
		}
		sort.Strings(names)
		hs := []any{}
		for _, h := range slices.Compact(names) {
			hs = append(hs, h)
		}
		files = append(files, map[string]any{
			"path": x.shown, "edits": float64(x.Edits), "sessions": len(x.BySession), "conflicts": conflictCounts[x.Path],
			"firstTs": jsx.NumOrNull(x.FirstTs), "lastTs": jsx.NumOrNull(x.LastTs), "harnesses": hs,
		})
	}
	return map[string]any{"files": files, "totalFiles": len(merged), "truncated": len(rows) > limit}
}

// shorten falls back to the raw path when fn gives nothing.
func shorten(fn func(string) string, raw string) (shown string) {
	defer func() {
		if recover() != nil || shown == "" {
			shown = raw
		}
	}()
	if fn != nil {
		shown = fn(raw)
	}
	return shown
}
