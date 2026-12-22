package vault

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// statFS lets a test fail the stat of one note.
type statFS struct {
	OSFS
	fail string
}

func (s *statFS) Stat(p string) (FileInfo, error) {
	if s.fail != "" && filepath.Base(p) == s.fail {
		return FileInfo{}, errors.New("no answer")
	}
	return s.OSFS.Stat(p)
}

// R100-A3: a listed note that could not be looked at counts as private, as an unreadable one does.
func TestNoteThatCannotBeLookedAtIsHidden(t *testing.T) {
	root := t.TempDir()
	for _, n := range []string{"open.md", "diary.md"} {
		if err := os.WriteFile(filepath.Join(root, n), []byte("# x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	v := New(Options{Root: root, FS: &statFS{fail: "diary.md"}, HidePrivate: true})
	pv, err := v.PrivacyView()
	if err != nil {
		t.Fatal(err)
	}
	if !pv.HiddenNames["diary.md"] || pv.IDs["diary.md"] || !pv.IDs["open.md"] {
		t.Errorf("view = %+v", pv)
	}
	if s, _ := v.Status(); s["hidden"] != 1 {
		t.Errorf("hidden notes = %v", s["hidden"])
	}
}
