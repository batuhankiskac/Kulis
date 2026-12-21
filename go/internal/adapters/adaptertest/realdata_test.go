package adaptertest_test

import (
	"os"
	"os/exec"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/adapters/claude"
	"kulis/internal/adapters/codex"
	"kulis/internal/adapters/omp"
)

// TestNodeDiffHome compares the Go and JS adapters on every transcript of a home directory. Opt-in (it reads
// whatever is there and needs node): KULIS_NODE_DIFF=1 [KULIS_DIFF_HOME=<dir>] go test -run NodeDiffHome.
func TestNodeDiffHome(t *testing.T) {
	if os.Getenv("KULIS_NODE_DIFF") == "" {
		t.Skip("set KULIS_NODE_DIFF=1 to compare against the Node adapters on a real home")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not found")
	}
	home := os.Getenv("KULIS_DIFF_HOME")
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	env := adapters.Env{Home: home, Platform: "linux"}
	for _, ad := range []adapters.Adapter{claude.New(), codex.New(), omp.New()} {
		refs := ad.Discover(env, adapters.DiscoverOpts{SinceMs: 1e12})
		var cases []adaptertest.Case
		for _, r := range refs {
			for _, n := range []int{1 << 30, 7} {
				c, err := adaptertest.FileCase(ad.ID(), r, n, adaptertest.Ctx{Now: 1.7e12, MtimeMs: 1.7e12})
				if err == nil {
					cases = append(cases, c)
				}
			}
		}
		if len(cases) == 0 {
			continue
		}
		want, err := adaptertest.RunNode(cases)
		if err != nil {
			t.Fatal(err)
		}
		bad := 0
		for i, c := range cases {
			got := adaptertest.RunGo(ad, c)
			if d := adaptertest.Diff(want[i], got); d != "" {
				bad++
				if bad <= 5 {
					t.Errorf("%s %s (batches %d):\n%s", ad.ID(), c.Name, len(c.Batches), d)
				}
			}
		}
		t.Logf("%s: %d cases, %d differ", ad.ID(), len(cases), bad)
	}
}
