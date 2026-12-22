package server

import (
	"strings"
	"testing"
	"time"
)

// R97-A5: a client that reads must get a patch larger than the buffer cap (every session at once after the initial scan).
func TestLargePatchReachesAReadingClient(t *testing.T) {
	s, bus := start(t)
	big := strings.Repeat("x", 3<<20)
	got := false
	sseFrames(t, s.Port, 5*time.Second, func(f map[string]any) bool {
		if f["type"] == "hello" {
			time.AfterFunc(100*time.Millisecond, func() {
				bus.Emit("patch", Patch{Sessions: []map[string]any{{"id": "a", "title": big}}})
			})
		}
		got = f["type"] == "patch"
		return got
	})
	if !got {
		t.Fatal("the client was dropped instead")
	}
}
