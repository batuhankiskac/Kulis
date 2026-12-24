package insights

import (
	"math"

	"kulis/internal/jsx"
)

// SessionFiles are the edits of one session.
type SessionFiles struct {
	Sid   string
	Files []FileEdit
}

// MergedFile is one file over several sessions. Path is RAW.
type MergedFile struct {
	Path            string
	Edits           int
	BySession       map[string]int
	FirstTs, LastTs float64 // NaN = no edit with a valid time
}

// MergeFiles adds the edit lists up by path, in the order the paths are first seen. The lists are not changed.
func MergeFiles(lists []SessionFiles) []*MergedFile {
	byPath := map[string]*MergedFile{}
	var out []*MergedFile
	for _, l := range lists {
		for _, f := range l.Files {
			if f.Path == "" {
				continue
			}
			m := byPath[f.Path]
			if m == nil {
				m = &MergedFile{Path: f.Path, BySession: map[string]int{}, FirstTs: math.NaN(), LastTs: math.NaN()}
				byPath[f.Path] = m
				out = append(out, m)
			}
			edits := max(f.Edits, 0)
			m.Edits += edits
			m.BySession[l.Sid] += edits
			if jsx.IsFinite(f.FirstTs) && !(m.FirstTs <= f.FirstTs) {
				m.FirstTs = f.FirstTs
			}
			if jsx.IsFinite(f.LastTs) && !(m.LastTs >= f.LastTs) {
				m.LastTs = f.LastTs
			}
		}
	}
	return out
}
