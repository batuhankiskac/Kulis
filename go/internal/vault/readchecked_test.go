package vault

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
)

// shortFS gives what a file on a failing disk, or one cut while it is read, gives: fewer bytes than its size.
type shortFS struct {
	OSFS
	rest *io.Reader // what the disk answers now; nil = the whole file
}

func (f shortFS) ReadChecked(p string, want FileInfo, max int64) ([]byte, error) {
	if *f.rest == nil {
		return f.OSFS.ReadChecked(p, want, max)
	}
	return readAll(*f.rest, want.Size)
}

// A short read was taken for the whole note: without its frontmatter a private note counted as public.
func TestShortReadStaysPrivateAndIsRetried(t *testing.T) {
	broken := errors.New("input/output error")
	for name, r := range map[string]io.Reader{
		"nothing": strings.NewReader(""), "cut": strings.NewReader("---\nprivate: "), "error": iotest.ErrReader(broken),
		"error later": io.MultiReader(strings.NewReader("--"), iotest.ErrReader(broken)),
	} {
		root := t.TempDir()
		if err := os.WriteFile(filepath.Join(root, "a.md"), []byte("---\nprivate: false\n---\nhello"), 0o600); err != nil {
			t.Fatal(err)
		}
		v := New(Options{Root: root, HidePrivate: true, FS: shortFS{rest: &r}})
		if ids := nodeIDs(t, v); len(ids) != 0 {
			t.Errorf("%s: %v is shown", name, ids)
		}
		r = nil
		v.Invalidate(nil)
		if ids := nodeIDs(t, v); len(ids) != 1 {
			t.Errorf("%s: not read again: %v", name, ids)
		}
	}
}
