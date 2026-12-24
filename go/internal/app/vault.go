package app

import (
	"sort"
	"strings"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/sessionfacts"
	"kulis/internal/vault"
)

// vaultWriters: which sessions edited these notes (newest first, at most 10), redacted. Takes a.mu.
func (a *App) vaultWriters(abs []string) []any {
	a.mu.Lock()
	defer a.mu.Unlock()
	type agg struct {
		ts float64
		n  int
	}
	by := map[string]*agg{}
	var order []string
	for _, p := range abs {
		for _, e := range a.insights.EditsOf(p) {
			if c := by[e.Sid]; c != nil {
				c.n++
				if e.Ts > c.ts {
					c.ts = e.Ts
				}
			} else {
				by[e.Sid] = &agg{e.Ts, 1}
				order = append(order, e.Sid)
			}
		}
	}
	type row struct {
		m  map[string]any
		ts float64
	}
	var rows []row
	for _, sid := range order {
		s := a.store.Get(sid)
		if s == nil {
			continue
		}
		v := by[sid]
		rows = append(rows, row{map[string]any{"id": sid, "harness": s.Harness, "title": jsx.StrOrNull(s.Title), "project": jsx.StrOrNull(s.Project), "ts": v.ts, "n": v.n}, v.ts})
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].ts > rows[j].ts })
	out := []any{}
	for i, r := range rows {
		if i >= 10 {
			break
		}
		out = append(out, r.m)
	}
	return a.out(out).([]any)
}

// vaultNotes finds the notes of the vault among the files of a session: the rows to show, and the indexes of the files
// that must not be named because their note is private. It can wait for the vault to be read, so it must not be called
// with a.mu held.
func (a *App) vaultNotes(files []sessionfacts.MergedFile) (notes []any, private map[int]bool) {
	notes, private = []any{}, map[int]bool{}
	root := a.vaultRoot
	if root == "" || a.vault == nil {
		return notes, private
	}
	type inv struct {
		i   int
		rel string
	}
	var inVault []inv
	for i, x := range files {
		if rel := sessionfacts.VaultRel(x.Path, root); rel != "" {
			inVault = append(inVault, inv{i, rel})
		}
	}
	pv := a.vault.PrivacyViewWithin(1500 * time.Millisecond)
	guard := a.vault.HidesPrivate()
	closed := guard && (pv == nil || pv.Truncated)
	placed := map[int]bool{}
	for _, v := range inVault {
		placed[v.i] = true
		if isNote(v.rel) {
			if pv != nil {
				if !pv.IDs[v.rel] {
					private[v.i] = true
				}
			} else if guard {
				private[v.i] = true
			}
		}
	}
	for i, x := range files {
		if placed[i] || !isNote(x.Path) {
			continue
		}
		if closed || (pv != nil && pv.HiddenNames[vault.HiddenNameKey(x.Path)]) {
			private[i] = true
		}
	}
	if pv != nil {
		for _, v := range inVault {
			if len(notes) >= drawerFilesMax {
				break
			}
			if pv.IDs[v.rel] && a.red.Str(v.rel) == v.rel {
				notes = append(notes, map[string]any{"path": v.rel, "edits": files[v.i].Edits})
			}
		}
	}
	return notes, private
}

func isNote(p string) bool {
	l := strings.ToLower(p)
	return strings.HasSuffix(l, ".md") || strings.HasSuffix(l, ".markdown")
}
