package stats

import (
	"fmt"
	"runtime"
	"testing"
)

// BenchmarkAddUsage reports the retained heap per ingested call (bytes/call) on a synthetic 200k-call history.
func BenchmarkAddUsage(b *testing.B) {
	for i := 0; i < b.N; i++ {
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		s := mk()
		const n = 200000
		for k := 0; k < n; k++ {
			s.AddUsage(Usage{Key: fmt.Sprintf("/home/demo/.claude/projects/x/%d.jsonl:%d", k%700, k), Ts: tNOW - float64(k%(60*24))*60000*30,
				Harness: []string{"claude", "codex", "omp"}[k%3], Provider: "anthropic", Model: []string{"opus", "sonnet", "haiku"}[k%3/1],
				Project: fmt.Sprintf("proj%d", k%25), SessionID: fmt.Sprintf("s%d", k%700), Tokens: tok(int64(k%5000), 300, 20000, 100),
				ApiEquivalentUsd: f(0.01), DurationMs: f(3000), TtftMs: f(500), SpeedBasis: "measured",
				ProjectKey: fmt.Sprintf("proj%d#000%d", k%25, k%25), ProjectName: fmt.Sprintf("proj%d", k%25), Branch: "main"})
		}
		s.Compute(tNOW)
		runtime.GC()
		runtime.ReadMemStats(&after)
		b.ReportMetric(float64(after.HeapAlloc-before.HeapAlloc)/n, "bytes/call")
		runtime.KeepAlive(s)
	}
}
