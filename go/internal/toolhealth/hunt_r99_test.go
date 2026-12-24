package toolhealth

import (
	"fmt"
	"testing"
)

// R99-A2: the caps keep the newest calls and tools by their time; the first scan reads the newest files first, so the
// first observed ones are not the oldest.
func TestCapsKeepNewest(t *testing.T) {
	h := New(Options{})
	h.capTools = 3
	call := func(name string, ts, ms float64, ok bool) {
		id := fmt.Sprint(name, ts)
		h.Observe(tool("k"+id, name, ts, id))
		h.Observe(result("r"+id, ts+ms, id, ok))
	}
	const now = 1e12
	for i := 0; i < maxDurationsPerTool; i++ {
		call("Bash", now-float64(i)*1000, 100, true)
	}
	for i := 0; i < maxDurationsPerTool+10; i++ { // older sessions, read later
		call("Bash", now-1e9-float64(i)*1000, 9000, true)
	}
	for i := 0; i < 5; i++ {
		call(fmt.Sprint("mcp__old__t", i), now-2e9-float64(i), 10, true)
	}
	r := findTool(h.Snapshot(now), "Bash")
	if r == nil {
		t.Fatal("the tool in use was dropped for older ones")
	}
	if r["p50Ms"] != 100.0 || r["calls"] != 2*maxDurationsPerTool+10 || r["latencySamples"] != maxDurationsPerTool {
		t.Errorf("%v", r)
	}
	if n := len(h.tools); n != 3 || len(h.toolOrder) != 3 {
		t.Errorf("%d tools held", n)
	}
}
