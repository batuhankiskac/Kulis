package credentials

import (
	"os"
	"path/filepath"
	"testing"

	"kulis/internal/safe"
)

// R100-D5, Windows: the claude CLI replaces its login file by a rename; reading it here must not make that fail.
func TestLoginCanBeReplacedWhileRead(t *testing.T) {
	p := filepath.Join(t.TempDir(), ".credentials.json")
	for _, n := range []string{p, p + ".new"} {
		if err := os.WriteFile(n, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	f, err := safe.OpenNoFollow(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// In two steps: whether one rename may replace an open file depends on the Windows version.
	for _, m := range [][2]string{{p, p + ".old"}, {p + ".new", p}} {
		if err := os.Rename(m[0], m[1]); err != nil {
			t.Fatalf("the CLI cannot save its login: %v", err)
		}
	}
}
