package droid

import (
	"path/filepath"
	"testing"

	"kulis/internal/adapters/adaptertest"
)

// testdata/golden.json.gz is frozen; every case must give the same events (and cursors).
func TestGolden(t *testing.T) {
	g := adaptertest.LoadGroupGolden(t, filepath.Join("testdata", "golden.json.gz"))
	adaptertest.CheckParseGolden(t, New(), g, 100)
}
