package insights

import (
	"fmt"
	"testing"
)

// R98-D7: the session cap drops the least recently active session by its events; the first scan reads the newest files
// first, so the first observed one is not the oldest.
func TestSessionCapKeepsNewest(t *testing.T) {
	m := make1(nil)
	m.ins.Observe(edit("today", T0, "/w/p/x.js"), nil)
	for i := 0; i < maxSessions+50; i++ {
		m.ins.Observe(edit(fmt.Sprint("old", i), T0-86400000-float64(i)*MIN, "/w/p/y.js"), nil)
	}
	if n := len(m.ins.Files("today").Files); n != 1 {
		t.Fatalf("%d files of the newest session left, want 1", n)
	}
	if n := m.ins.sess.len(); n > maxSessions {
		t.Fatalf("%d sessions held", n)
	}
}
