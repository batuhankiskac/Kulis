package pricing

import (
	"os"
	"path/filepath"
	"testing"
)

// R99-D3: a price that is no finite number skips that entry; it is not a price of 0.
func TestHugePriceSkipsTheEntry(t *testing.T) {
	p := filepath.Join(t.TempDir(), "pricing.json")
	if err := os.WriteFile(p, []byte(`{"models":[{"match":"claude-*","inputPerM":1e999,"outputPerM":2},{"match":"gpt-*","inputPerM":1,"outputPerM":2}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	tb := Load("", p)
	if len(tb.Models) != 1 || tb.Models[0].Match != "gpt-*" || len(tb.Warnings) != 1 {
		t.Fatalf("%d entries, warnings %v", len(tb.Models), tb.Warnings)
	}
}
