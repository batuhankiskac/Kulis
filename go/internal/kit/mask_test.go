package kit

import (
	"math/rand"
	"regexp"
	"testing"
)

func TestMaskIDsMatchesRegexes(t *testing.T) {
	hexRun := regexp.MustCompile(`(?i)\b[0-9a-f]{8,}\b`)
	digitRun := regexp.MustCompile(`\d{3,}`)
	alphabet := []rune("0123456789abcdefABCDEFxyz_ -./:é#")
	r := rand.New(rand.NewSource(1))
	for n := 0; n < 20000; n++ {
		b := make([]rune, r.Intn(40))
		for i := range b {
			b[i] = alphabet[r.Intn(len(alphabet))]
		}
		s := string(b)
		want := digitRun.ReplaceAllLiteralString(hexRun.ReplaceAllLiteralString(s, "#"), "#")
		if got := maskIDs(s); got != want {
			t.Fatalf("maskIDs(%q) = %q, want %q", s, got, want)
		}
	}
}
