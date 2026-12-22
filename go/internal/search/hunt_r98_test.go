package search

import (
	"fmt"
	"testing"
)

// R98-D1: ForgetSession must drop every snippet, also when the session list is compacted while it is being emptied.
func TestForgetSessionDropsLongSessions(t *testing.T) {
	for _, n := range []int{1, 60, 65, 66, 130, 283, 500, 900} {
		s := New(Options{})
		for i := 0; i < n; i++ {
			s.Index(msg("hid", float64(i), "zebra note", "", fmt.Sprintf("h%d", i)), Meta{})
			s.Index(msg("other", float64(i), "zebra other", "", fmt.Sprintf("o%d", i)), Meta{})
		}
		other := min(n, 500)
		if !s.ForgetSession("hid") {
			t.Fatal(n, "not found")
		}
		if s.Size() != other {
			t.Errorf("%d snippets: %d live after forgetting, want %d", n, s.Size(), other)
		}
		if r := results(s.Query("note", 50, NaN)); len(r) != 0 {
			t.Errorf("%d snippets: %d results of the forgotten session", n, len(r))
		}
		s.Index(msg("hid", 1e6, "zebra again", "", "again"), Meta{})
		if s.Size() != other+1 {
			t.Errorf("%d snippets: size %d after re-adding", n, s.Size())
		}
	}
}

// R98-D5: the global cap drops the oldest snippets by their time, so an old transcript that is read last does not push
// a recent session out of the index.
func TestGlobalCapKeepsNewest(t *testing.T) {
	for _, global := range []int{10, 200, 2048} {
		s := New(Options{Global: global})
		for i := 0; i < 5; i++ {
			s.Index(msg("today", 1e6+float64(i), "fresh note", "", ""), Meta{})
		}
		for sid := 0; sid < 130; sid++ {
			for i := 0; i < 20; i++ {
				s.Index(msg(fmt.Sprint("old", sid), float64(i), "stale note", "", ""), Meta{})
			}
		}
		if n := len(results(s.Query("fresh", 50, NaN))); n != 5 {
			t.Errorf("cap %d: %d of 5 recent snippets left", global, n)
		}
		if n := s.Size(); n > global || n < global-global/16 {
			t.Errorf("cap %d: size %d", global, n)
		}
	}
}

// R98-D5: a transcript that is read again, after its keys left the bounded set, neither repeats its snippets nor
// pushes its newest ones out.
func TestReplayAfterManyOthers(t *testing.T) {
	s := New(Options{PerSession: 5, Global: 100})
	today := func() {
		for i := 0; i < 8; i++ {
			s.Index(msg("today", 1e6+float64(i), "fresh note", "", fmt.Sprint("t", i)), Meta{})
		}
	}
	today()
	for i := 0; i < 1000; i++ {
		s.Index(msg(fmt.Sprint("old", i), float64(i), "stale note", "", fmt.Sprint("o", i)), Meta{})
	}
	today()
	var got []float64
	for _, r := range results(s.Query("fresh", 50, NaN)) {
		got = append(got, r["ts"].(float64)-1e6)
	}
	if fmt.Sprint(got) != "[7 6 5 4 3]" {
		t.Errorf("snippets after a second read: %v", got)
	}
}
