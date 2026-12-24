package safe

import (
	"math"
	"testing"
	"time"
)

// Every form that one of the earlier parsers (adapters, live limits, ~/.claude.json) accepted.
func TestParseDateForms(t *testing.T) {
	local := time.Local
	time.Local = time.FixedZone("X", 3*3600)
	defer func() { time.Local = local }()
	noon := float64(time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC).UnixMilli())
	const hour = 3_600_000.0
	for s, want := range map[string]float64{
		"2026-01-20T12:00:00.000Z":        noon,
		"2026-01-20T12:00:00,250Z":        noon + 250,
		"2026-01-20T12:00:00.123456789Z":  noon + 123,
		"2026-01-20T13:00:00+01:00":       noon,
		"2026-01-20T15:00:00.000+0300":    noon,
		"2026-01-20T12:00Z":               noon,
		"2026-01-20T15:00:00":             noon, // no zone: local
		"2026-01-20T15:00":                noon,
		"2026-01-20":                      noon - 12*hour,
		"2026-01":                         noon - 12*hour - 19*24*hour,
		"Tue, 20 Jan 2026 12:00:00 GMT":   noon,
		"Tue, 20 Jan 2026 13:00:00 +0100": noon,
	} {
		if got := ParseDate(s); got != want {
			t.Errorf("%s: %v, want %v", s, got, want)
		}
	}
	for _, s := range []string{"", "x", "1780000000", "soon"} {
		if !math.IsNaN(ParseDate(s)) {
			t.Error(s)
		}
	}
}
