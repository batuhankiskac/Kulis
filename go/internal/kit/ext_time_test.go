package kit

import (
	"testing"
	"time"

	"kulis/internal/adapters/jv"
)

// R5-05 class: toMs reads SQLite naive datetime text as UTC whatever the local zone.
func TestToMsNaiveIsUTC(t *testing.T) {
	prev := time.Local
	time.Local = time.FixedZone("EST", -5*3600)
	defer func() { time.Local = prev }()
	want := float64(time.Date(2026, 1, 7, 10, 0, 0, 0, time.UTC).UnixMilli())
	for _, v := range []any{"2026-01-07 10:00:00", jv.Raw(`"2026-01-07 10:00:00"`), "2026-01-07T10:00:00Z"} {
		if got, ok := ToMs(v); !ok || got != want {
			t.Errorf("ToMs(%v) = %v %v, want %v", v, got, ok, want)
		}
	}
	if got, _ := ToMs("2026-01-07 10:00:00.250"); got != want+250 {
		t.Errorf("fraction: %v", got)
	}
	if got, ok := ToMs(jv.Raw(`1700000000`)); !ok || got != 1700000000000 {
		t.Errorf("number: %v", got)
	}
}
