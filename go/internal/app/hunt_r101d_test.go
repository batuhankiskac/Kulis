package app

import (
	"os"
	"path/filepath"
	"testing"

	"kulis/internal/event"
)

// R101-D2: the disk of a hidden path did not answer at the start. Its link is followed later, and answers given before
// that do not stay.
func TestHiddenLinkIsFollowedLater(t *testing.T) {
	w := realTemp(t)
	mkdirs(t, filepath.Join(w, "disk", "one"))
	link := filepath.Join(w, "alias")
	a := startHidden(t, `{"projects":[],"paths":["`+filepath.ToSlash(link)+`"]}`) // the link is not there yet
	in := func(key string) event.Event {
		ev := cwdEvent("s1", filepath.Join(w, "disk", "one"))
		ev.Key += key
		return ev
	}
	a.ingestLocked([]event.Event{in("a")})
	assertShown(t, a, map[string]bool{"s1": true})
	if err := os.Symlink(filepath.Join(w, "disk"), link); err != nil {
		t.Skip("no symbolic links here")
	}
	a.mu.Lock()
	a.x.hiddenLinks = []string{filepath.ToSlash(link)} // as after a lookup without an answer
	a.mu.Unlock()
	a.ingestLocked([]event.Event{in("b")})
	assertShown(t, a, map[string]bool{"s1": false})
	if len(a.x.hiddenLinks) != 0 {
		t.Errorf("still asked: %v", a.x.hiddenLinks)
	}
}
