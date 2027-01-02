package credentials

import (
	"errors"
	"slices"
	"testing"
)

func TestOwnOpencodeGoKey(t *testing.T) {
	const key = "own-key-aaaaaaaa"
	utf16le := func(s string) (b []byte) {
		for i := range len(s) {
			b = append(b, s[i], 0)
		}
		return b
	}
	stored := func(b []byte, err error) func(string) ([]byte, error) {
		return func(target string) ([]byte, error) {
			if target != OpencodeGoItem {
				t.Errorf("target %q", target)
			}
			return b, err
		}
	}
	keychain := func(out string, err error) ExecFunc {
		return func(name string, args []string, _, _ int) (string, error) {
			if name != security || !slices.Equal(args, []string{"find-generic-password", "-s", OpencodeGoItem, "-w"}) {
				t.Errorf("ran %s %v", name, args)
			}
			return out, err
		}
	}
	never := Options{Exec: func(string, []string, int, int) (string, error) { t.Error("ran a program"); return "", nil }, ReadStored: stored(nil, errors.New("none"))}
	with := func(platform string, o Options) Options { o.Platform = platform; return o }
	for _, c := range []struct {
		name string
		o    Options
		env  string
		want string
	}{
		{"cmdkey", with("win32", Options{ReadStored: stored(utf16le(key), nil)}), "", key},
		{"plain bytes", with("windows", Options{ReadStored: stored([]byte(key), nil)}), "", key},
		{"none on windows", with("win32", never), "", ""},
		{"not a key", with("win32", Options{ReadStored: stored(utf16le("two words here"), nil)}), "", ""},
		{"keychain", with("darwin", Options{Exec: keychain(key+"\n", nil)}), "", key},
		{"none in the keychain", with("darwin", Options{Exec: keychain("", errors.New("44"))}), "", ""},
		{"variable first", with("darwin", never), " " + key + " ", key},
		{"linux", with("linux", never), "", ""},
		{"linux variable", with("linux", never), key, key},
	} {
		got := ""
		if k := ReadOwnOpencodeGoKey(c.o, c.env); k != nil {
			got = k.Token
		}
		if got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}
