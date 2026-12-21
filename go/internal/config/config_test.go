package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func real(t *testing.T, p string) string {
	t.Helper()
	r, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func cfgFile(t *testing.T, home string, body any) string {
	t.Helper()
	dir := filepath.Join(home, ".config", "kulis")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "vault.json")
	var text string
	if s, ok := body.(string); ok {
		text = s
	} else {
		b, _ := json.Marshal(body)
		text = string(b)
	}
	if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestNothingConfigured(t *testing.T) {
	r := ReadVaultConfig(Options{Home: t.TempDir()})
	eq(t, r.Connected, false)
	eq(t, r.Reason, "none")
}

func TestVaultJSON(t *testing.T) {
	home, vault := t.TempDir(), t.TempDir()
	cfgFile(t, home, map[string]any{"path": vault})
	r := ReadVaultConfig(Options{Home: home})
	eq(t, r.Map(), map[string]any{"connected": true, "root": real(t, vault), "hidePrivate": false})
	p := filepath.Join(home, "elsewhere.json")
	_ = os.WriteFile(p, []byte(`{"path":`+strings.TrimSpace(mustJSON(vault))+`,"hidePrivate":true}`), 0o600)
	o := ReadVaultConfig(Options{Home: home, OverridePath: p})
	eq(t, o.Connected, true)
	eq(t, o.HidePrivate, true)
}

func mustJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func TestTilde(t *testing.T) {
	home := t.TempDir()
	_ = os.Mkdir(filepath.Join(home, "notes"), 0o700)
	cfgFile(t, home, map[string]any{"path": "~/notes"})
	r := ReadVaultConfig(Options{Home: home})
	eq(t, r.Connected, true)
	eq(t, r.Root, real(t, filepath.Join(home, "notes")))
	eq(t, ReadVaultConfig(Options{Home: t.TempDir(), Flag: "~/x"}).Connected, false)
	h2 := t.TempDir()
	_ = os.Mkdir(filepath.Join(h2, "v"), 0o700)
	eq(t, ReadVaultConfig(Options{Home: h2, Flag: "~/v"}).Root, real(t, filepath.Join(h2, "v")))
}

func TestFlagWins(t *testing.T) {
	home, a, b := t.TempDir(), t.TempDir(), t.TempDir()
	cfgFile(t, home, map[string]any{"path": a, "hidePrivate": true})
	r := ReadVaultConfig(Options{Home: home, Flag: b})
	eq(t, r.Connected, true)
	eq(t, r.Root, real(t, b))
	eq(t, r.HidePrivate, true)
}

func TestReasons(t *testing.T) {
	home := t.TempDir()
	cfgFile(t, home, "{not json")
	r := ReadVaultConfig(Options{Home: home})
	var ks []string
	for k := range r.Map() {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	eq(t, ks, []string{"connected", "reason"})
	eq(t, r.Reason, "bad_json")
	cfgFile(t, home, mustJSON(map[string]any{"path": "/x", "pad": strings.Repeat("a", 70*1024)}))
	eq(t, ReadVaultConfig(Options{Home: home}).Reason, "too_large")
	cfgFile(t, home, map[string]any{"path": "relative/dir"})
	eq(t, ReadVaultConfig(Options{Home: home}).Reason, "not_absolute")
	cfgFile(t, home, map[string]any{"path": filepath.Join(home, "does-not-exist")})
	eq(t, ReadVaultConfig(Options{Home: home}).Reason, "not_found")
	f := filepath.Join(home, "afile")
	_ = os.WriteFile(f, []byte("x"), 0o600)
	cfgFile(t, home, map[string]any{"path": f})
	eq(t, ReadVaultConfig(Options{Home: home}).Reason, "not_dir")
}

func TestFlagReasons(t *testing.T) {
	home := t.TempDir()
	eq(t, ReadVaultConfig(Options{Home: home, Flag: "rel/path"}).Reason, "not_absolute")
	eq(t, ReadVaultConfig(Options{Home: home, Flag: filepath.Join(home, "nope")}).Reason, "not_found")
	for _, body := range []string{"null", "[]", "42", `{"path":42}`, "{}"} {
		cfgFile(t, home, body)
		r := ReadVaultConfig(Options{Home: home})
		eq(t, r.Connected, false, body)
		if r.Reason == "" {
			t.Fatal(body)
		}
	}
}

func TestBrokenFileFailsClosed(t *testing.T) {
	d := t.TempDir()
	vault := filepath.Join(d, "notes")
	_ = os.Mkdir(vault, 0o700)
	cfg := filepath.Join(d, "vault.json")
	_ = os.WriteFile(cfg, []byte(`{"path": `+mustJSON(vault)+`, "hidePrivate": true,}`+"\n"), 0o600)
	r := ReadVaultConfig(Options{OverridePath: cfg, Flag: vault})
	eq(t, r.Connected, true)
	eq(t, r.HidePrivate, true)
	_ = os.WriteFile(cfg, []byte(mustJSON(map[string]any{"path": vault})), 0o600)
	eq(t, ReadVaultConfig(Options{OverridePath: cfg, Flag: vault}).HidePrivate, false)
	_ = os.Remove(cfg)
	eq(t, ReadVaultConfig(Options{OverridePath: cfg, Flag: vault}).HidePrivate, false)
}

func TestNotRegularFailsClosed(t *testing.T) {
	d := t.TempDir()
	vault := filepath.Join(d, "notes")
	_ = os.Mkdir(vault, 0o700)
	cfg := filepath.Join(d, "vault.json")
	_ = os.Mkdir(cfg, 0o700)
	eq(t, ReadVaultConfig(Options{OverridePath: cfg, Flag: vault}).HidePrivate, true)
	eq(t, ReadVaultConfig(Options{OverridePath: cfg}).Reason, "unreadable")
	_ = os.Remove(cfg)
	if os.Symlink(filepath.Join(d, "gone.json"), cfg) == nil {
		eq(t, ReadVaultConfig(Options{OverridePath: cfg, Flag: vault}).HidePrivate, true)
		eq(t, ReadVaultConfig(Options{OverridePath: cfg}).Reason, "unreadable")
		_ = os.Remove(cfg)
	}
	eq(t, ReadVaultConfig(Options{OverridePath: cfg}).Reason, "none")
	// A vault.json under a dangling symlinked directory also fails closed.
	if os.Symlink(filepath.Join(d, "unmounted", "kulis"), filepath.Join(d, "kulis")) == nil {
		eq(t, ReadVaultConfig(Options{OverridePath: filepath.Join(d, "kulis", "vault.json"), Flag: vault}).HidePrivate, true)
	}
	eq(t, ReadVaultConfig(Options{OverridePath: filepath.Join(d, "nothere", "vault.json")}).Reason, "none")
}

func TestHidePrivateTyposAndBOM(t *testing.T) {
	d := t.TempDir()
	notes := filepath.Join(d, "notes")
	_ = os.Mkdir(notes, 0o700)
	f := filepath.Join(d, "v.json")
	for _, v := range []string{`"true"`, `"yes"`, "1", "true", `" ON "`} {
		_ = os.WriteFile(f, []byte(`{"path":`+mustJSON(notes)+`,"hidePrivate":`+v+`}`), 0o600)
		eq(t, ReadVaultConfig(Options{OverridePath: f}).HidePrivate, true, v)
	}
	for _, v := range []string{"false", `"no"`, "0", "2"} {
		_ = os.WriteFile(f, []byte(`{"path":`+mustJSON(notes)+`,"hidePrivate":`+v+`}`), 0o600)
		eq(t, ReadVaultConfig(Options{OverridePath: f}).HidePrivate, false, v)
	}
	_ = os.WriteFile(f, []byte("\uFEFF"+`{"path":`+mustJSON(notes)+`}`), 0o600)
	eq(t, ReadVaultConfig(Options{OverridePath: f}).Connected, true)
	b, _ := json.Marshal(ReadVaultConfig(Options{OverridePath: f}))
	if !strings.Contains(string(b), `"connected":true`) {
		t.Fatal(string(b))
	}
}
