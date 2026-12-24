package nfc

import "testing"

func TestString(t *testing.T) {
	cases := [][2]string{
		{"", ""},
		{"plain ascii", "plain ascii"},
		{"re\u0301sume\u0301", "r\u00e9sum\u00e9"},
		{"r\u00e9sum\u00e9", "r\u00e9sum\u00e9"},
		{"g\u0306s\u0327", "\u011f\u015f"},        // Turkish breve / cedilla
		{"I\u0307", "\u0130"},                     // I + dot above
		{"\u212b", "\u00c5"},                      // Angstrom sign (singleton)
		{"a\u0323\u0302", "\u1ead"},               // canonical order already fine
		{"a\u0302\u0323", "\u1ead"},               // reordered then composed
		{"\u1100\u1161\u11a8", "\uac01"},          // Hangul L V T
		{"\uac00\u11a8", "\uac01"},                // Hangul LV + T
		{"\u0344", "\u0308\u0301"},                // excluded composite
		{"\u0301abc", "\u0301abc"},                // leading non-starter
		{"e\u0301\U0001F600", "\u00e9\U0001F600"}, // astral passes through
		{"\U0001D15E", "\U0001D157\U0001D165"},    // musical symbol (composition exclusion)
		{"\u0915\u093c", "\u0915\u093c"},          // Devanagari nukta: excluded
	}
	for _, c := range cases {
		if got := String(c[0]); got != c[1] {
			t.Errorf("String(%+q) = %+q want %+q", c[0], got, c[1])
		}
	}
}

func TestQuickPathNoAlloc(t *testing.T) {
	s := "an already normalized line, with ünïcödé and 😀"
	if n := testing.AllocsPerRun(100, func() { _ = String(s) }); n != 0 {
		t.Fatal(n)
	}
}

func TestNFDAndNFKC(t *testing.T) {
	cases := []struct{ in, nfd, nfkc string }{
		{"plain", "plain", "plain"},
		{"\u00e9\uac01", "e\u0301\u1100\u1161\u11a8", "\u00e9\uac01"},
		{"\u212b", "A\u030a", "\u00c5"},
		{"\ufb01\uff21\u00bd\u00a0", "\ufb01\uff21\u00bd\u00a0", "fiA1\u20442 "}, // compatibility: NFKC only
		{"\U0001d419\u2168", "\U0001d419\u2168", "ZIX"},                          // end of a run, several letters
		{"\U0001ccd6\U0001ccf0\ua7f1", "\U0001ccd6\U0001ccf0\ua7f1", "A0S"},      // newer than 15.1
		{"a\u0302\u0323", "a\u0323\u0302", "\u1ead"},
		{"\xff\xc2", "\ufffd\ufffd", "\ufffd\ufffd"},
	}
	for _, c := range cases {
		if d, k := NFD(c.in), NFKC(c.in); d != c.nfd || k != c.nfkc {
			t.Errorf("%+q: NFD %+q want %+q, NFKC %+q want %+q", c.in, d, c.nfd, k, c.nfkc)
		}
	}
}
