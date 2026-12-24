package insights

import (
	"fmt"
	"testing"
)

// R99-A1: the caps on conflict pairs and on edited paths drop the oldest by their edits; the first scan reads the newest
// files first, so the first observed ones are the most recent.
func TestConflictCapsKeepNewest(t *testing.T) {
	m := make1(nil)
	m.ins.Observe(edit("a", T0-2*MIN, "/w/p/now.js"), nil)
	m.ins.Observe(edit("b", T0-MIN, "/w/p/now.js"), nil)
	m.ins.Observe(edit("a", T0-MIN, "/w/p/note.md"), nil)
	for i := 0; i < maxPaths+50; i++ {
		ts := T0 - 86400000 - float64(i)*MIN
		p := fmt.Sprintf("/w/old/%d.js", i)
		m.ins.Observe(edit("old1", ts, p), nil)
		if i < maxPairs+50 {
			m.ins.Observe(edit("old2", ts+1000, p), nil)
		}
	}
	if n := len(m.ins.Conflicts(T0)); n != 1 {
		t.Errorf("%d active conflicts, want the one of the last minutes", n)
	}
	if n := len(m.ins.EditsOf("/w/p/note.md")); n != 1 {
		t.Errorf("%d edits of the newest path left, want 1", n)
	}
	if m.ins.pairs.Len() > maxPairs || m.ins.paths.Len() > maxPaths {
		t.Errorf("caps exceeded: %d pairs, %d paths", m.ins.pairs.Len(), m.ins.paths.Len())
	}
	m.ins.Observe(edit("c", T0, "/w/p/note.md"), nil) // and a conflict with it is still found
	if n := len(m.ins.Conflicts(T0)); n != 2 {
		t.Errorf("%d active conflicts, want 2", n)
	}
}
