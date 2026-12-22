package pi

import (
	"testing"

	"kulis/internal/adapters"
)

// The copied head of a forked file can span several batches (the tailer hands over at most 4 MiB at a time).
func TestForkHeaderSurvivesBatchSplit(t *testing.T) {
	lines := []string{
		`{"type":"session","id":"FORK","timestamp":"2026-01-15T12:00:00.000Z","cwd":"/w/p","parentSession":"ORIG"}`,
		`{"type":"message","id":"a1","timestamp":"2026-01-15T10:00:00.000Z","message":{"role":"assistant","model":"m","content":[],"usage":{"input":10,"output":5}}}`,
		`{"type":"message","id":"a2","timestamp":"2026-01-15T13:00:00.000Z","message":{"role":"assistant","model":"m","content":[],"usage":{"input":10,"output":5}}}`,
	}
	fs := &adapters.FileState{}
	var got []string
	for i, l := range lines {
		for _, e := range New().Parse(adapters.SourceRef{Path: "/x/1_FORK.jsonl", SessionHint: "FORK"},
			[]adapters.Record{{Raw: []byte(l), Offset: int64(i)}}, &adapters.ParseCtx{Now: 1768500000000, FileState: fs}) {
			if e.Type == "usage" {
				got = append(got, e.CopiedFrom)
			}
		}
	}
	if len(got) != 2 || got[0] != "ORIG" || got[1] != "" {
		t.Errorf("copiedFrom = %q", got)
	}
}
