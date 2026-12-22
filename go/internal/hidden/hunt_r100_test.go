package hidden

import "testing"

// R100-D3: a folder reported with the Windows long-path prefix is the same folder.
func TestHiddenPathWithLongPathPrefix(t *testing.T) {
	f := NewFilter(map[string]any{"paths": []any{`C:\work\private`, `\\srv\share\private`}})
	for _, c := range []string{`\\?\C:\work\private`, `\\?\c:\Work\Private\app`, `//?/C:/work/private/app`, `\\.\C:\work\private`, `\\?\UNC\srv\share\private\app`} {
		if !f.IsHiddenCwd(c) {
			t.Errorf("%s is shown", c)
		}
	}
	for _, c := range []string{`\\?\C:\work\private2`, `\\?\D:\work\private`, `\\?\UNC\srv\share2\private`} {
		if f.IsHiddenCwd(c) {
			t.Errorf("%s is hidden", c)
		}
	}
	g := NewFilter(map[string]any{"paths": []any{`\\?\C:\work\private`}})
	if !g.IsHiddenCwd(`C:/work/private/app`) {
		t.Error("a configured path with the prefix hides nothing")
	}
}
