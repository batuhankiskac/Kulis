package jsx

import (
	"testing"
	"time"
)

// R98-D2: where daylight saving starts at midnight, the day starts at the first existing moment, as in JS, not in the
// last hour of the day before.
func TestLocalMidnightInDSTGap(t *testing.T) {
	old := time.Local
	defer func() { time.Local = old }()
	for _, c := range []struct {
		zone string
		y    int
		m    time.Month
		d    int
		want string
	}{
		{"America/Santiago", 2025, 9, 7, "2025-09-07T04:00:00Z"},
		{"America/Havana", 2025, 3, 9, "2025-03-09T05:00:00Z"},
		{"Atlantic/Azores", 2025, 3, 30, "2025-03-30T01:00:00Z"},
		{"Africa/Cairo", 2025, 4, 25, "2025-04-24T22:00:00Z"},
		{"Asia/Beirut", 2025, 3, 30, "2025-03-29T22:00:00Z"},
		{"America/Santiago", 2025, 4, 6, "2025-04-06T04:00:00Z"},
		{"America/Havana", 2025, 11, 2, "2025-11-02T04:00:00Z"},
		{"Europe/Berlin", 2025, 3, 30, "2025-03-29T23:00:00Z"},
		{"Europe/Berlin", 2025, 12, 32, "2025-12-31T23:00:00Z"},
	} {
		loc, err := time.LoadLocation(c.zone)
		if err != nil {
			t.Skip("no time zone data: ", err)
		}
		time.Local = loc
		if got := time.UnixMilli(int64(LocalMidnight(c.y, c.m, c.d))).UTC().Format(time.RFC3339); got != c.want {
			t.Errorf("%s %d-%d-%d: %s, want %s", c.zone, c.y, c.m, c.d, got, c.want)
		}
	}
}
