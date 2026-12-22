package registry

import (
	"os"
	"path/filepath"
	"testing"
)

// R100-D7, Windows: a database deleted and created again at once gets the creation time of the old one; it is still
// another file, whose rows start over.
func TestRecreatedFileHasANewIdentity(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.db")
	id := func() string {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		s, _ := fileIdentity(p, fi)
		return s
	}
	first := id()
	if first == "" || id() != first {
		t.Fatal("a file written again is another one")
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if id() == first {
		t.Fatal("a new file has the identity of the old one")
	}
}
