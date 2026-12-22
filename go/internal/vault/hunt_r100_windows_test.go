package vault

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"kulis/internal/config"
)

// R100-D1, Windows: a vault below a junction (a Documents folder moved to another drive) was "not found".
func TestVaultBelowAJunction(t *testing.T) {
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for f, text := range map[string]string{"docs/vault/Note.md": "# Note\n", "docs/vault/sub/b.md": "[[Note]]\n", "docs/vault/secret.md": "---\nprivate: true\n---\nx\n", "out/x.md": "# out\n"} {
		p := filepath.Join(w, filepath.FromSlash(f))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	mk := func(link, target string) {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", filepath.Join(w, link), filepath.Join(w, target)).CombinedOutput(); err != nil {
			t.Skipf("no junctions here: %v %s", err, out)
		}
	}
	mk("moved", "docs")
	mk(`docs\vault\out`, "out")
	mk(`docs\vault\out.md`, "out")
	root := filepath.Join(w, "moved", "vault")
	if c := config.ReadVaultConfig(config.Options{Home: w, Flag: root}); !c.Connected || c.Root != filepath.Join(w, "docs", "vault") {
		t.Errorf("config: %+v", c)
	}
	v := New(Options{Root: root, HidePrivate: true})
	for _, n := range []string{"Note.md", "sub/b.md"} {
		if _, err := v.Note(n); err != nil {
			t.Errorf("%s: %v", n, err)
		}
	}
	for _, n := range []string{"secret.md", "SECRET.MD", "secret.md:x.md", "secret.md::$DATA", "Note.md:x.md", "out/x.md", "out.md"} {
		if _, err := v.Note(n); err == nil {
			t.Errorf("%s is shown", n)
		}
	}
	pv, err := v.PrivacyView()
	if err != nil || !pv.IDs["Note.md"] || pv.IDs["secret.md"] || pv.IDs["out/x.md"] {
		t.Errorf("index: %+v %v", pv, err)
	}
}
