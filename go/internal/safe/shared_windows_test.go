//go:build windows

package safe

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSharedOpenLetsOthersRename(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "vault")
	for _, n := range []string{"b.md", "a.md"} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ents, err := ReadDir(dir)
	if err != nil || len(ents) != 2 || ents[0].Name() != "a.md" || !ents[0].Type().IsRegular() {
		t.Fatalf("listing: %v %v", ents, err)
	}
	if _, err := ReadDir(filepath.Join(dir, "a.md")); err == nil {
		t.Error("a file listed as a folder")
	}
	if _, err := ReadDir(filepath.Join(base, "none")); !os.IsNotExist(err) {
		t.Errorf("missing folder: %v", err)
	}
	d, err := OpenShared(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	if err := os.Rename(dir, filepath.Join(base, "old")); err != nil {
		t.Fatalf("a folder being listed cannot be renamed: %v", err)
	}
}

func TestOpenFileCanBeRenamedAndDeleted(t *testing.T) {
	p := filepath.Join(t.TempDir(), "a.jsonl")
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := OpenShared(p)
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
