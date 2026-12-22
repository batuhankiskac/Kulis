package repocommits

import (
	"fmt"
	"testing"
)

// R99-A7: with more sessions than are looked at, the newest count; sessions that start after the first scan come last.
func TestSessionCapKeepsNewest(t *testing.T) {
	in := SnapshotInput{At: baseMs + 3600_000, Projects: []ProjectIn{{Key: "k#1", Name: "k", Root: "/w/k", LastTs: baseMs}},
		ReadReflog: func(string) (string, bool) {
			return L{neu: sha("a"), sec: baseS, msg: "commit: today"}.String() + "\n", true
		}}
	for i := 0; i < maxSessions; i++ {
		ts := baseMs - 86400_000*5 - float64(i)*1000
		in.Sessions = append(in.Sessions, SessionIn{ID: fmt.Sprint("old", i), ProjectKey: "k#1", StartedAt: ts, LastActivityAt: ts + 500})
	}
	in.Sessions = append(in.Sessions, SessionIn{ID: "live", ProjectKey: "k#1", StartedAt: baseMs - 60_000, LastActivityAt: baseMs + 60_000})
	res := New(Options{Now: func() float64 { return in.At }}).Snapshot(in)
	c := res["projects"].([]any)[0].(map[string]any)["commits"].([]any)[0].(map[string]any)
	if c["matched"] == nil {
		t.Fatal("the commit is not linked to the live session")
	}
	if in.Sessions[0].ID != "old0" {
		t.Fatal("the input was reordered")
	}
}
