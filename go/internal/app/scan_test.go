package app

import (
	"slices"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

// An adapter without a table entry could read nothing; an entry without an adapter would be an open allowlist nobody
// uses.
func TestAdaptersAndTableAgree(t *testing.T) {
	var got, want []string
	for _, a := range builtinAdapters() {
		got = append(got, a.ID())
		if h, _ := harness.Get(a.ID()); a.Label() != h.Label || a.Color() != h.Color || a.Confidence() != h.Confidence {
			t.Errorf("%s does not take its name, colour or confidence from the table", a.ID())
		}
	}
	for _, h := range harness.All {
		want = append(want, h.ID)
	}
	if !slices.Equal(got, want) {
		t.Errorf("adapters %v\ntable    %v", got, want)
	}
}

func TestNoAdapterFindsAnythingWithoutFiles(t *testing.T) {
	for _, home := range []string{"", t.TempDir()} {
		env := harness.Env{Home: home, Platform: jsx.Platform()}
		for _, a := range builtinAdapters() {
			if d := a.Detect(env); d.State != "absent" {
				t.Errorf("%s in home %q: %+v", a.ID(), home, d)
			}
			if a.Roots(env) == nil || len(a.Discover(env, adapters.DiscoverOpts{})) != 0 {
				t.Errorf("%s in home %q: nil roots, or files found", a.ID(), home)
			}
		}
	}
}
