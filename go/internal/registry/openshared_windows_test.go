//go:build windows

package registry

import (
	"os"
	"path/filepath"
	"testing"
)

func TestOpenFileCanBeRenamedAndDeleted(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := openRO(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := os.Rename(p, p+".old"); err != nil {
		t.Fatalf("the agent cannot rename a file Kulis is reading: %v", err)
	}
	if err := os.Remove(p + ".old"); err != nil {
		t.Fatalf("the agent cannot delete a file Kulis is reading: %v", err)
	}
}
