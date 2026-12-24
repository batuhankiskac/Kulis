package app

import (
	"slices"
	"testing"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/server"
)

type brokenPart struct{}

func (brokenPart) ForgetSession(id string) { panic("cannot forget " + id) }

// A part that fails keeps no other part from forgetting a session and no client from being told, and it is reported
// once, by its name alone.
func TestAFailingPartDoesNotKeepASession(t *testing.T) {
	a := startHidden(t, `{}`)
	var removed []string
	defer a.bus.Subscribe(func(_ string, payload any) {
		if p, ok := payload.(server.Patch); ok {
			removed = append(removed, p.Removed...)
		}
	})()
	ids := []string{"zz-one", "zz-two"}
	for _, id := range ids {
		a.ingestLocked([]event.Event{{Key: id, Harness: "claude", SessionID: id, Ts: jsx.NowMs(), Type: "session"}})
	}
	var failed []string
	a.o.OnFailure = func(part string) { failed = append(failed, part) }
	a.mu.Lock()
	a.perSession = append([]sessionForgetter{brokenPart{}}, a.perSession...)
	for _, id := range ids {
		a.dropSession(id)
	}
	left := a.store.Get(ids[0]) != nil || a.store.Get(ids[1]) != nil
	a.mu.Unlock()
	if left || !slices.Equal(removed, ids) {
		t.Errorf("still listed: %v, clients told about %v", left, removed)
	}
	if !slices.Equal(failed, []string{"app.brokenPart"}) {
		t.Errorf("reported: %q", failed)
	}
}
