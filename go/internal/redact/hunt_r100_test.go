package redact

import (
	"strings"
	"testing"
)

// R100-B7: credential formats that the general rules do not recognise. The values are made up.
func TestMoreCredentialFormats(t *testing.T) {
	r := New("/home/demo", "demo", false)
	hex := strings.Repeat("0a1b2c3d", 4)
	for name, secret := range map[string]string{
		"workspace token":   "dapi" + hex,
		"age key":           "AGE-SECRET-KEY-1" + strings.Repeat("QPZRY9X8", 7),
		"license-like key":  "NRAK-" + strings.Repeat("AB3", 9),
		"ci token":          "glrt-" + strings.Repeat("aB3x", 5),
		"payment key":       "sk_live_" + strings.Repeat("aBcD", 6),
		"private app token": "pat-eu1-" + hex[:8] + "-0a1b-2c3d-4e5f-" + hex[:12],
		"bot token":         "M" + strings.Repeat("Tk3", 8) + ".Gabc_1." + strings.Repeat("xY9", 10),
	} {
		for _, text := range []string{secret, "use " + secret + ", then", `{"a":"` + secret + `"}`} {
			if got, want := r.Str(text), strings.ReplaceAll(text, secret, "[redacted]"); got != want {
				t.Errorf("%s: %q", name, got)
			}
		}
	}
	conn := "AccountName=acct;AccountKey=" + strings.Repeat("ab/Cd+3", 12) + "==;EndpointSuffix=x"
	if got := r.Str(conn); got != "AccountName=acct;AccountKey=[redacted];EndpointSuffix=x" {
		t.Errorf("connection string: %q", got)
	}
	for _, keep := range []string{"dapi and dapibus", "glob-pattern-for-all-the-files", "gl-matrix-is-a-library-name", "sk_live_mode",
		"pat-eu1", "Module.method.AnotherVeryLongIdentifierNameHere", "NotificationServiceProviders.update.anotherVeryLongIdentifierName", "AccountKey=short"} {
		if got := r.Str(keep); got != keep {
			t.Errorf("%q became %q", keep, got)
		}
	}
}

// R100-B5: a text that ends inside the home path, and the other spellings of a Windows home folder.
func TestCutAndRespelledHome(t *testing.T) {
	r := New("/home/alexandra", "", false)
	for in, want := range map[string]string{
		"see /home/alex": "see ~", "see /home/alexandr…": "see ~…", "see /home/alexandra/x": "see ~/x", "/home/a": "~",
		"see /home/": "see /home/", "see /home": "see /home", "see /home/bob": "see /home/bob", "/home/alex/x": "/home/alex/x",
	} {
		if got := r.Str(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
	if got := New("/root", "", false).Str("a and /r"); got != "a and /r" {
		t.Errorf("one letter below the root: %q", got)
	}
	w := New(`C:\Users\alexandra`, "someone", false)
	for in, want := range map[string]string{`C:\Users\alexandra\x`: `~\x`, "C:/Use" + "rs/alexandra/x": "~/x", `C:\\Users\\alexandra\\x`: `~\\x`, `C:\Users\alex`: "~"} {
		if got := w.Str(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}

// R101-D1: a home folder that holds more than the user's name, cut after that name.
func TestCutHomeThatExtendsTheUserName(t *testing.T) {
	r := New("/home/alexandra.office", "alexandra", false)
	if got := r.Str("see /home/alexandra.off…"); got != "see ~…" {
		t.Errorf("got %q", got)
	}
}
