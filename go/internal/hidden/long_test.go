package hidden

import (
	"strings"
	"testing"
)

// A long entry was cut, so it matched nothing and the project was shown.
func TestLongEntriesHide(t *testing.T) {
	long := strings.Repeat("n", 230)
	deep := "/w" + strings.Repeat("/"+long, 30)
	for _, c := range []struct {
		name   string
		config map[string]any
		cwd    string
	}{
		{"long path", map[string]any{"paths": []any{"/w/" + long + "/" + long}}, "/w/" + long + "/" + long + "/src"},
		{"long name", map[string]any{"projects": []any{long}}, "/w/" + long},
		{"cwd over 4096", map[string]any{"projects": []any{"secret"}}, deep + "/secret"},
		{"path over 4096", map[string]any{"paths": []any{deep + "/secret"}}, deep + "/secret/src"},
	} {
		if !NewFilter(c.config).IsHiddenCwd(c.cwd) {
			t.Errorf("%s: shown", c.name)
		}
	}
	if f := NewFilter(map[string]any{"paths": []any{"/w/" + long + "/a"}}); f.IsHiddenCwd("/w/" + long + "/b") {
		t.Error("a sibling with the same long head is hidden")
	}
}

// The archives keep the first 120 or 200 units of a name or key.
func TestClippedArchiveNamesHide(t *testing.T) {
	name := strings.Repeat("n", 100) + strings.Repeat("e\u0301", 65) // decomposed: a cut can fall between the letter and its accent
	for _, f := range []*Filter{
		NewFilter(map[string]any{"projects": []any{name}}),
		NewFilter(map[string]any{"paths": []any{"/w/" + name}}),
	} {
		for _, n := range []int{119, 120, 121, 200} {
			if !f.IsHiddenArchiveName(string([]rune(name)[:n])) {
				t.Errorf("%d units: shown", n)
			}
		}
		if f.IsHiddenArchiveName(strings.Repeat("n", 99)+"x"+strings.Repeat("e", 20)) || f.IsHiddenArchiveName("nnn") {
			t.Error("another name is hidden")
		}
	}
	if f := NewFilter(map[string]any{"projects": []any{strings.Repeat("n", 196)}}); !f.IsHiddenArchiveName(strings.Repeat("n", 196) + "#ab1") {
		t.Error("a key cut inside its suffix is shown")
	}
}
