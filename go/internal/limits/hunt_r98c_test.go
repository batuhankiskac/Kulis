package limits

import (
	"os"
	"path/filepath"
	"testing"
)

// R98-C3: a number beyond float64 in the user's limits.json must not switch the rest of the file off.
func TestHugeNumberKeepsNetworkSwitches(t *testing.T) {
	p := filepath.Join(t.TempDir(), "limits.json")
	if err := os.WriteFile(p, []byte(`{"network":{"live":false,"prices":false,"status":false},"rates":[{"id":"x","perMinute":1e999}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	c := LoadConfig(LoadOptions{OverridePath: p})
	if sw := ResolveNetworkSwitches(c, nil, false); sw.Live || sw.Prices || sw.Status {
		t.Fatalf("switches ignored: %+v %v", sw, c.Warnings)
	}
}
