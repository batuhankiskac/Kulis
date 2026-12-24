// Package sessionfacts: pure helpers behind the drawer summary fields of
// /api/session (files, filesMore): which files a session and its subagents edited.
//
// Invariants:
//   - Pure: no I/O, no clock, never panics on odd input. Callers pass raw absolute paths IN and must shorten every
//     path that leaves through a payload.
//   - Descendants walks children breadth-first with a visited set and a hard cap, so cycles or huge trees stay bounded.
package sessionfacts

import (
	"math"
	"sort"

	"kulis/internal/insights"
)

const DefaultMaxDescendants = 200

// Descendants returns the ids of all descendants of id (not id itself), breadth-first, at most max. children returns
// the child ids of a session (nil when unknown).
func Descendants(id string, children func(id string) []string, max int) (out []string) {
	out = []string{}
	defer func() { _ = recover() }()
	seen := map[string]bool{id: true}
	queue := []string{id}
	for len(queue) > 0 && len(out) < max {
		cur := queue[0]
		queue = queue[1:]
		var kids []string
		if children != nil {
			kids = children(cur)
		}
		for _, c := range kids {
			if seen[c] {
				continue
			}
			seen[c] = true
			out = append(out, c)
			queue = append(queue, c)
			if len(out) >= max {
				break
			}
		}
	}
	return out
}

// MergedFile is one row of MergeFiles: Sub counts the edits made by subagents. Path is RAW.
type MergedFile struct {
	Path   string  `json:"path"`
	Edits  int     `json:"edits"`
	Sub    int     `json:"sub"`
	LastTs float64 `json:"lastTs"`
}

type Merged struct {
	Files   []MergedFile `json:"files"`
	Dropped int          `json:"dropped"`
}

// MergeFiles merges the edit lists of a session and of its subagents into rows, most edits first (then newest, then
// path), plus the dropped total.
func MergeFiles(own insights.FileList, subs []insights.FileList) Merged {
	dropped := own.Dropped
	lists := []insights.SessionFiles{{Sid: "own", Files: own.Files}}
	for _, s := range subs {
		dropped += s.Dropped
		lists = append(lists, insights.SessionFiles{Sid: "sub", Files: s.Files})
	}
	files := []MergedFile{}
	for _, m := range insights.MergeFiles(lists) {
		last := m.LastTs
		if math.IsNaN(last) {
			last = 0
		}
		files = append(files, MergedFile{Path: m.Path, Edits: m.Edits, Sub: m.BySession["sub"], LastTs: last})
	}
	sort.SliceStable(files, func(i, j int) bool {
		x, y := files[i], files[j]
		if x.Edits != y.Edits {
			return x.Edits > y.Edits
		}
		if x.LastTs != y.LastTs {
			return x.LastTs > y.LastTs
		}
		return x.Path < y.Path
	})
	return Merged{Files: files, Dropped: dropped}
}
