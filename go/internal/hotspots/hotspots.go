// Package hotspots is the port of src/core/hotspots.js: aggregates per-file edit activity of one project's sessions
// into ranked hot files.
//
// Invariants:
//   - Aggregation is keyed by RAW path (cut to 2000 UTF-16 units); Shorten is applied only to the output row.
//   - FilesOf returning nil or panicking counts as empty.
//   - Conflicts count rows where either endpoint is one of the given session ids, once per row per path.
//   - Inputs are never mutated; output is sorted edits desc, lastTs desc (missing last), path asc and capped at
//     MaxFiles.
package hotspots

import (
	"math"
	"sort"
	"strings"

	"kulis/internal/insights"
	"kulis/internal/jsx"
)

const maxPathLen = 2000

// Session is one {id, harness} input row.
type Session struct {
	ID      string
	Harness string
}

// Options are the buildHotspots arguments.
type Options struct {
	Sessions  []Session
	FilesOf   func(sid string) []insights.FileEdit // e.g. func(sid) { return ins.Files(sid).Files }
	Conflicts []insights.Conflict                  // e.g. ins.RawConflicts(now)
	Shorten   func(p string) string                // default: identity
	MaxFiles  *int                                 // nil = 120
}

type row struct {
	path      string
	edits     float64
	firstTs   *float64
	lastTs    *float64
	sids      map[string]bool
	harnesses map[string]bool
}

func fin(n float64) bool { return !math.IsNaN(n) && !math.IsInf(n, 0) }

func cut(p string) string {
	if len(p) > maxPathLen && jsx.Len(p) > maxPathLen {
		return jsx.Head(p, maxPathLen)
	}
	return p
}

// Build is buildHotspots(o): {files: [{path, edits, sessions, conflicts, firstTs, lastTs, harnesses}], totalFiles,
// truncated}. firstTs/lastTs are nil when no valid timestamp was seen.
func Build(o Options) map[string]any {
	limit := 120
	if o.MaxFiles != nil {
		limit = *o.MaxFiles
		if limit < 0 {
			limit = 0
		}
	}
	type sess struct{ id, harness string }
	var ids []sess
	idSet := map[string]bool{}
	for _, s := range o.Sessions {
		if s.ID == "" || idSet[s.ID] {
			continue
		}
		idSet[s.ID] = true
		ids = append(ids, sess{s.ID, strings.TrimSpace(s.Harness)})
	}

	byPath := map[string]*row{}
	var order []*row
	for _, s := range ids {
		var list []insights.FileEdit
		if o.FilesOf != nil {
			func() {
				defer func() {
					if recover() != nil {
						list = nil
					}
				}()
				list = o.FilesOf(s.id)
			}()
		}
		for _, f := range list {
			if f.Path == "" {
				continue
			}
			raw := cut(f.Path)
			r := byPath[raw]
			if r == nil {
				r = &row{path: raw, sids: map[string]bool{}, harnesses: map[string]bool{}}
				byPath[raw] = r
				order = append(order, r)
			}
			r.sids[s.id] = true
			if s.harness != "" {
				r.harnesses[s.harness] = true
			}
			if f.Edits > 0 {
				r.edits += float64(f.Edits)
			}
			if fin(f.FirstTs) && (r.firstTs == nil || f.FirstTs < *r.firstTs) {
				v := f.FirstTs
				r.firstTs = &v
			}
			if fin(f.LastTs) && (r.lastTs == nil || f.LastTs > *r.lastTs) {
				v := f.LastTs
				r.lastTs = &v
			}
		}
	}

	conflictCounts := map[string]int{}
	for _, c := range o.Conflicts {
		if c.Path == "" || (!idSet[c.A] && !idSet[c.B]) {
			continue
		}
		conflictCounts[cut(c.Path)]++
	}

	type outRow struct {
		raw, path string
		r         *row
	}
	rows := make([]outRow, 0, len(order))
	for _, r := range order {
		shown := r.path
		if o.Shorten != nil {
			func() {
				defer func() {
					if recover() != nil {
						shown = r.path
					}
				}()
				shown = o.Shorten(r.path)
			}()
		}
		if shown == "" {
			shown = r.path
		}
		rows = append(rows, outRow{raw: r.path, path: shown, r: r})
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.r.edits != b.r.edits {
			return a.r.edits > b.r.edits
		}
		al, bl := a.r.lastTs, b.r.lastTs
		if (al == nil) != (bl == nil) {
			return bl == nil
		}
		if al != nil && *al != *bl {
			return *al > *bl
		}
		if a.path != b.path {
			return a.path < b.path
		}
		return a.raw < b.raw
	})
	total := len(rows)
	files := []any{}
	for i, x := range rows {
		if i >= limit {
			break
		}
		names := make([]string, 0, len(x.r.harnesses))
		for h := range x.r.harnesses {
			names = append(names, h)
		}
		sort.Strings(names)
		hs := make([]any, len(names))
		for k, h := range names {
			hs[k] = h
		}
		var first, lastTs any
		if x.r.firstTs != nil {
			first = *x.r.firstTs
		}
		if x.r.lastTs != nil {
			lastTs = *x.r.lastTs
		}
		files = append(files, map[string]any{
			"path": x.path, "edits": x.r.edits, "sessions": len(x.r.sids), "conflicts": conflictCounts[x.raw],
			"firstTs": first, "lastTs": lastTs, "harnesses": hs,
		})
	}
	return map[string]any{"files": files, "totalFiles": total, "truncated": total > limit}
}
