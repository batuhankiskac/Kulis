package vault

import "testing"

func TestRelPath(t *testing.T) {
	cases := [][3]string{
		{"/srv/vault/Ideas/a.md", "/srv/vault", "Ideas/a.md"},
		{"/srv/vault/a.markdown", "/srv/vault/", "a.markdown"},
		{"/srv/vault/a.js", "/srv/vault", ""},
		{"/srv/vaultx/a.md", "/srv/vault", ""},
		{"/srv/vault/.obsidian/x.md", "/srv/vault", ""},
		{"/srv/vault/../etc/x.md", "/srv/vault", ""},
		{"", "/srv/vault", ""},
		{`C:\v\n\a.md`, `C:\v`, "n/a.md"},
		{"/srv/vault/A.MD", "/srv/vault", "A.MD"},
		{"/srv/vault//a.md", "/srv/vault", ""},
		{"/srv/vault/re\u0301sume\u0301.md", "/srv/vault", "r\u00e9sum\u00e9.md"},
		{"/srv/vault/a.md", "///", ""},
	}
	for _, c := range cases {
		if got := RelPath(c[0], c[1]); got != c[2] {
			t.Errorf("RelPath(%q,%q)=%q want %q", c[0], c[1], got, c[2])
		}
	}
}
