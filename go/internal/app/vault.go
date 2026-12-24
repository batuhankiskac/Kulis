package app

import (
	"sort"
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

// The privacy of notes (hidePrivate in vault.json). Every list of edited files that leaves the app asks privateNote: the
// session drawer, the hot files and the conflicts (sessions, snapshot, replay, notifications).

// privacyWait bounds how long a request waits for the vault to be read.
const privacyWait = 1500 * time.Millisecond

// mayBePrivate reports whether the privacy of this path matters at all.
func (a *App) mayBePrivate(p string) bool {
	return a.vault != nil && a.vault.HidesPrivate() && vault.IsNote(p)
}

// privateNote reports whether a file must not be named, by what the vault knows (pv; nil = nothing yet). It fails
// closed: a note of the vault is private until the index shows it, and every note is while there is no index. A note
// outside the vault counts when it has the name of a private one: it can be the same file through a link.
func (a *App) privateNote(p string, pv *vault.PrivacyView) bool {
	if !a.mayBePrivate(p) {
		return false
	}
	if pv == nil {
		return true
	}
	if rel := vault.RelPath(p, a.vaultRoot); rel != "" {
		return !pv.IDs[rel]
	}
	return pv.Truncated || pv.HiddenNames[vault.HiddenNameKey(p)]
}

// hidesConflict is privateNote for what is built with a.mu held: by the last known index, without waiting for the vault.
// refreshInsightFlags sends the sessions again whose conflicts a newer index shows or hides.
func (a *App) hidesConflict(p string) bool {
	return a.mayBePrivate(p) && a.privateNote(p, a.vault.KnownPrivacyView())
}

// vaultNotes finds the notes of the vault among the files of a session: the rows to show, and the indexes of the files
// that must not be named because their note is private (or gone from the vault). It can wait for the vault to be read, so
// it must not be called with a.mu held.
func (a *App) vaultNotes(files []sessionfacts.MergedFile) (notes []any, unnamed map[int]bool) {
	notes, unnamed = []any{}, map[int]bool{}
	if a.vault == nil {
		return notes, unnamed
	}
	pv := a.vault.PrivacyViewWithin(privacyWait)
	for i, x := range files {
		if a.privateNote(x.Path, pv) {
			unnamed[i] = true
			continue
		}
		rel := vault.RelPath(x.Path, a.vaultRoot)
		switch {
		case pv == nil || rel == "":
		case !pv.IDs[rel]:
			unnamed[i] = true
		case len(notes) < drawerFilesMax && a.red.Str(rel) == rel:
			notes = append(notes, map[string]any{"path": rel, "edits": x.Edits})
		}
	}
	return notes, unnamed
}
