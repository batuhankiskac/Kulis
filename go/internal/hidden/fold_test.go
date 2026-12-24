package hidden

import (
	"testing"

	"kulis/internal/jsx"
)

// A hidden project must match its folder however the two sides spell the same letters.
func TestHiddenUnicodeSpelling(t *testing.T) {
	const nfc, nfd = "caf\u00e9", "cafe\u0301"
	for _, c := range [][2]string{{nfc, nfd}, {nfd, nfc}, {"\u03bf\u03b4\u03bf\u03c2", "\u039f\u0394\u039f\u03a3"}, {"\u0130zmir", "izmir"}} {
		if !NewFilter(map[string]any{"projects": []any{c[0]}}).IsHiddenCwd("/w/" + c[1]) {
			t.Errorf("project %q shows %q", c[0], c[1])
		}
		if !NewFilter(map[string]any{"paths": []any{"/w/" + c[0]}}).IsHiddenCwd("/w/" + c[1] + "/src") {
			t.Errorf("path %q shows %q", c[0], c[1])
		}
	}
}

// A number JSON.parse accepts but a float64 cannot hold must not drop the whole config (that would show every project).
func TestHiddenConfigHugeNumber(t *testing.T) {
	for _, s := range []string{`{"v":1e999,"projects":["a"]}`, `{"projects":[1e999,"a"]}`, `[1e999,"a"]`} {
		v, err := jsx.ParseJSONText([]byte(s))
		if err != nil {
			t.Fatal(err)
		}
		if c, _ := NormalizeConfig(v); len(c.Projects) != 1 || c.Projects[0] != "a" {
			t.Errorf("%s -> %v", s, c)
		}
	}
}
