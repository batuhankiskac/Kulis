package testhealth

import (
	"fmt"
	"testing"
)

// R98-D4: the run timeline keeps the newest runs, also when an older transcript is read after a newer one.
func TestTimelineKeepsNewestRuns(t *testing.T) {
	h := New(Options{MaxRunsPerProject: num(3)})
	add := func(n int, id string, ts float64) {
		for i := 0; i < n; i++ {
			c, at := fmt.Sprintf("%s%d", id, i), ts+float64(i)*1000
			h.Observe(toolEv("t"+c, at, c, "npm test"), meta("p"))
			h.Observe(resultEv("r"+c, at+100, c, yes), meta("p"))
		}
	}
	add(2, "new", T0)
	add(5, "old", T0-86400000)
	var tss []any
	for _, r := range proj(h.Snapshot(T0+6000), 0)["timeline"].([]any) {
		tss = append(tss, r.(map[string]any)["ts"])
	}
	eqJSON(t, tss, []any{T0 - 86400000 + 4000, T0, T0 + 1000}, "timeline")
}

// R98-D6: a transcript that is read again does not count its runs twice, however many other tool calls came between.
func TestReplayedRunCountsOnce(t *testing.T) {
	h := New(Options{})
	run := func() {
		h.Observe(toolEv("t", T0, "c", "npm test"), meta("p"))
		h.Observe(resultEv("r", T0+100, "c", yes), meta("p"))
	}
	run()
	for i := 0; i < maxSeen; i++ {
		c := fmt.Sprintf("x%d", i)
		h.Observe(toolEv("t"+c, T0, c, "ls"), meta("p"))
		h.Observe(resultEv("r"+c, T0, c, yes), meta("p"))
	}
	run()
	eqJSON(t, h.Snapshot(T0 + 1000)["totals"].(map[string]any)["runs"], 1, "runs")
}
