package app

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/safe"
)

// R97-C1: an omp process that runs but has no transcript yet is listed from its ready file. The path guard of the
// app's own registry must let that file through, also when ~/.omp is a link to another folder.
func TestPendingOmpStartIsListedThroughTheAppGuard(t *testing.T) {
	for _, linked := range []bool{false, true} {
		t.Run(fmt.Sprint("linked=", linked), func(t *testing.T) {
			home := t.TempDir()
			omp := filepath.Join(home, ".omp")
			if linked {
				omp = filepath.Join(t.TempDir(), "dotomp")
				if err := os.MkdirAll(omp, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(omp, filepath.Join(home, ".omp")); err != nil {
					t.Skip("no symlinks here:", err)
				}
			}
			for _, d := range []string{filepath.Join(omp, "agent", "sessions"), filepath.Join(omp, "debug")} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			pid, at := os.Getpid(), time.Now().Add(-time.Minute).UnixMilli()
			body := fmt.Sprintf(`{"pid":%d,"startedAt":%d}`, pid, at)
			if err := os.WriteFile(filepath.Join(omp, "debug", fmt.Sprint(pid, ".ready")), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
			a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true})
			if err != nil {
				t.Fatal(err)
			}
			defer a.Close()
			want := fmt.Sprintf("omp:start:%d:%d", pid, at)
			for end := time.Now().Add(6 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
				for _, x := range getJSON(t, a.Port(), "/api/snapshot")["sessions"].([]any) {
					if x.(map[string]any)["id"] == want {
						return
					}
				}
			}
			t.Errorf("the started process %s is not listed", want)
		})
	}
}

// R97-C1: only the start markers of that folder are readable, not the logs next to them.
func TestOmpDebugFolderStaysClosedExceptStartMarkers(t *testing.T) {
	home := t.TempDir()
	env := adapters.Env{Home: home}
	for name, want := range map[string]bool{"12.ready": true, "12.log": false, "x.ready": false, "12.ready.bak": false, "sub/12.ready": false} {
		if got := safe.IsAllowedPath("omp", filepath.Join(home, ".omp", "debug", filepath.FromSlash(name)), env); got != want {
			t.Errorf("%s: allowed %v, want %v", name, got, want)
		}
	}
}
