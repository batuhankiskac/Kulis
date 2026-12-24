package history

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// R98-C2: a number beyond float64 is null in every section, so the sections still encode.
func TestHugeNumberIsNull(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Dir(Path(home)), 0o700); err != nil {
		t.Fatal(err)
	}
	body := `{"v":1,"savedAt":1,"stats":{"days":{}},"limits":{"claude":{"tier":"x","calibrated":[1e999,2]}}}`
	if err := os.WriteFile(Path(home), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	s := New(home, nil).Load()
	b, err := json.Marshal(s.Sections["limits"])
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"claude":{"calibrated":[null,2],"tier":"x"}}` {
		t.Fatalf("%s", b)
	}
}
