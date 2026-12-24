package registry

import (
	"testing"
	"time"

	"kulis/internal/adapters"
)

// The app asks for the health with its own lock held: an adapter that hangs on a dead mount must not hold it up.
func TestHealthDoesNotWaitForDetect(t *testing.T) {
	entered, release := make(chan struct{}, 10), make(chan struct{})
	slow := &fkAdapter{id: "slow", label: "S", dir: t.TempDir(), detect: func() adapters.Detect {
		entered <- struct{}{}
		<-release
		return adapters.Detect{State: "ok", Reason: "found"}
	}}
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "fast", label: "F", dir: t.TempDir()}, slow}, Options{})
	state := func(when string) []map[string]any {
		t.Helper()
		got := make(chan []map[string]any, 1)
		go func() { got <- r.Health() }()
		select {
		case h := <-got:
			return h
		case <-time.After(3 * time.Second):
			close(release)
			t.Fatal("Health waits for Detect " + when)
			return nil
		}
	}
	if h := state("before the scan"); h[1]["state"] != "absent" || h[1]["reason"] != "not scanned yet" {
		t.Errorf("before the scan: %v", h[1])
	}
	done := make(chan struct{})
	go func() { jsScan(r, nil); close(done) }()
	<-entered
	if h := state("during the scan"); h[0]["state"] != "ok" || h[1]["state"] != "absent" {
		t.Errorf("during the scan: %v", h)
	}
	close(release)
	<-done
	if h := state("after the scan"); h[1]["state"] != "ok" || h[1]["reason"] != "found" {
		t.Errorf("after the scan: %v", h[1])
	}
}

// The first scan can take a while: Health shows what was detected before the files are read.
func TestHealthShowsDetectedStateDuringTheFirstScan(t *testing.T) {
	var seen []map[string]any
	var r *Registry
	first := &fkAdapter{id: "a", label: "A", dir: t.TempDir()}
	first.discover = func(adapters.DiscoverOpts) []adapters.SourceRef { seen = r.Health(); return nil }
	r = jsReg([]adapters.Adapter{first, &fkAdapter{id: "b", label: "B", dir: t.TempDir()}}, Options{})
	jsScan(r, nil)
	if len(seen) != 2 || seen[0]["state"] != "ok" || seen[1]["state"] != "ok" || seen[1]["lastScanAt"] != nil {
		t.Errorf("while the first adapter is walked: %v", seen)
	}
}
