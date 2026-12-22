package jsx

import "time"

// LocalMidnight is new Date(y, m - 1, d).getTime() in time.Local (d may overflow the month). Where daylight saving
// starts at midnight that time does not exist; JS then takes the first moment after the gap, while time.Date can give
// the last hour of the day before.
func LocalMidnight(y int, m time.Month, d int) float64 {
	t := time.Date(y, m, d, 0, 0, 0, 0, time.Local)
	if h := t.Hour(); h >= 12 { // still the day before: move past the gap
		_, before := t.Zone()
		_, after := t.Add(12 * time.Hour).Zone()
		t = t.Add(time.Duration(after-before) * time.Second)
	}
	return float64(t.UnixMilli())
}
