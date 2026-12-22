package dayfeed

import (
	"testing"
	"time"
)

// R98-D2: on the day daylight saving starts at midnight, the feed day starts after the gap; the last hour of the day
// before still belongs to the day before.
func TestDayStartWhereMidnightIsSkipped(t *testing.T) {
	loc, err := time.LoadLocation("America/Santiago")
	if err != nil {
		t.Skip("no time zone data: ", err)
	}
	old := time.Local
	time.Local = loc
	defer func() { time.Local = old }()
	late := float64(time.Date(2025, 9, 6, 23, 30, 0, 0, loc).UnixMilli())
	next := late + 60*60*1000 // 01:30 on 7 September
	f := New(Options{})
	ev := f.AddAlert(Alert{Kind: "limit", At: &late})
	if ev["ts"] != late {
		t.Fatalf("an alert at 23:30 was moved by %v ms", ev["ts"].(float64)-late)
	}
	if n := len(f.Snapshot(next)["events"].([]any)); n != 0 {
		t.Fatalf("%d events of the day before in the new day", n)
	}
}
