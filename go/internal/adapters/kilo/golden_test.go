package kilo

import (
	"path/filepath"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
)

// testdata/golden.json.gz is generated from the JS adapter by
// go/internal/adapters/adaptertest/testdata/gen_droid_group.mjs (JS test calls, synthetic and mutated records,
// sqlite scripts); every case must give the same events (and cursors) as Node.
func TestGolden(t *testing.T) {
	g := adaptertest.LoadGroupGolden(t, filepath.Join("testdata", "golden.json.gz"))
	adaptertest.CheckParseGolden(t, New(), g, 100)
	adaptertest.CheckDBGolden(t, New().(adapters.SQLite), g, 10)
}
