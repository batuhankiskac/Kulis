package safe

import (
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

func TestPlainPath(t *testing.T) { // R100-D3
	for in, want := range map[string]string{
		`\\?\C:\a\b`: `C:\a\b`, `//?/c:/a`: `c:/a`, `\\.\C:\a`: `C:\a`, `\\?\UNC\srv\share\a`: `\\srv\share\a`,
		`\\?\Volume{1}\a`: `\\?\Volume{1}\a`, `\\srv\share`: `\\srv\share`, `/a/b`: `/a/b`, `C:\a`: `C:\a`, ``: ``,
	} {
		if got := PlainPath(in); got != want {
			t.Errorf("%s -> %s, want %s", in, got, want)
		}
	}
}

// R100-D6: Go marks a file in a cloud folder on Windows irregular; a junction gets the same mode and is not a file.
func TestRegularOn(t *testing.T) {
	for _, c := range []struct {
		goos   string
		m      fs.FileMode
		folder bool
		want   bool
	}{
		{"linux", 0o644, false, true}, {"windows", 0o666, false, true}, {"windows", fs.ModeIrregular | 0o666, false, true},
		{"windows", fs.ModeIrregular | 0o666, true, false}, {"linux", fs.ModeIrregular, false, false},
		{"windows", fs.ModeSymlink, false, false}, {"windows", fs.ModeDir | fs.ModeIrregular, true, false},
	} {
		if got := regularOn(c.goos, c.m, c.folder); got != c.want {
			t.Errorf("%+v: %v", c, got)
		}
	}
}

// R100-D2: links are followed as far as they can be; the rest of a path that is not there is kept.
func TestFollowLinks(t *testing.T) {
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(w, "real", "dir")
	if err := os.MkdirAll(real, 0o755); err != nil {
		t.Fatal(err)
	}
	link := func(target, name string) {
		if err := os.Symlink(target, filepath.Join(w, name)); err != nil {
			t.Skip("no symlinks here")
		}
	}
	link(real, "abs")
	link(filepath.Join("real", "..", "abs"), "rel")
	link(filepath.Join(w, "gone", "x"), "dangling")
	link("loop", "loop")
	for in, want := range map[string]string{
		"real/dir": "real/dir", "abs": "real/dir", "rel": "real/dir", "rel/new/file": "real/dir/new/file", "dangling/y": "gone/x/y", "none/y": "none/y",
	} {
		got, err := FollowLinks(filepath.Join(w, filepath.FromSlash(in)))
		if want = filepath.Join(w, filepath.FromSlash(want)); got != want {
			t.Errorf("%s -> %s, want %s", in, got, want)
		}
		if _, serr := os.Stat(want); (serr == nil) != (err == nil) {
			t.Errorf("%s: error %v", in, err)
		}
		if ev, everr := filepath.EvalSymlinks(filepath.Join(w, filepath.FromSlash(in))); everr == nil && ev != got {
			t.Errorf("%s: EvalSymlinks gives %s", in, ev)
		}
	}
	if _, err := FollowLinks(filepath.Join(w, "loop")); err == nil {
		t.Error("a loop has no error")
	}
}
