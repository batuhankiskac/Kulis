package kit

import (
	"runtime"
	"testing"
)

func TestBasename(t *testing.T) {
	cases := map[string]string{"": "", "/": "", "a": "a", "/x/y.db": "y.db", "/x/y/": "y", "x//": "x"}
	if runtime.GOOS == "windows" {
		cases[`C:\x\y.db`] = "y.db"
		cases[`C:\x\y\`] = "y"
	} else {
		cases[`C:\x\y.db`] = `C:\x\y.db`
	}
	for in, want := range cases {
		if got := Basename(in); got != want {
			t.Errorf("Basename(%q) = %q, want %q", in, got, want)
		}
	}
	if BasenameExt("/a/b.jsonl", ".jsonl") != "b" || BasenameExt("/a/.jsonl", ".jsonl") != ".jsonl" {
		t.Error("BasenameExt")
	}
}
