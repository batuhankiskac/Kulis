package vault

import (
	"io/fs"
	"strings"
	"testing"
	"time"

	"kulis/internal/nfc"
)

func TestUTF8TextMaximalSubpart(t *testing.T) {
	for in, want := range map[string]string{
		"a\xe2\x82b": "a\ufffdb", "\xf0\x9f\x98": "\ufffd", "\xed\xa0\x80": "\ufffd\ufffd\ufffd", "\xe0\x80": "\ufffd\ufffd",
		"\xc3\x28": "\ufffd(", "\xff\xc3\xa9": "\ufffd\u00e9", "\xf4\x90": "\ufffd\ufffd", "\xe2\xe2\x82\xac": "\ufffd\u20ac",
	} {
		if got := utf8Text([]byte(in)); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}

// One long run of combining marks took minutes to normalize.
func TestNormalizeMarksLinear(t *testing.T) {
	start := time.Now()
	nfcJS("a" + strings.Repeat("\u0301\u0316", 100000))
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("took %v", d)
	}
}

// Letters newer than the generated tables: Node folds them to ASCII, so a private marker spelled with them must be seen.
func TestNFKCNewerLetters(t *testing.T) {
	if got := nfc.NFKC("\U0001ccd6\U0001ccf0\ua7f1"); got != "A0S" {
		t.Errorf("got %q", got)
	}
}

// OneDrive files are reparse points: Go reports them as ModeIrregular, Node as plain files.
func TestCloudFileIsRegular(t *testing.T) {
	if !regularOn("windows", fs.ModeIrregular|0o666) || regularOn("linux", fs.ModeIrregular) {
		t.Error("cloud file")
	}
	for _, m := range []fs.FileMode{fs.ModeDir | fs.ModeIrregular, fs.ModeSymlink, fs.ModeNamedPipe, fs.ModeDevice} {
		if regularOn("windows", m) {
			t.Errorf("%v is not a file", m)
		}
	}
}
