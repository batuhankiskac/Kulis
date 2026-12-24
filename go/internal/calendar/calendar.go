// Package calendar is the one home of the local calendar: which local day and hour a moment falls in, how a day is
// labelled, and which days the dashboard's today / 7 day / 30 day windows cover.
//
// Days are whole numbers: the count of calendar days since 1970-01-01 of the LOCAL date. The offset is looked up for
// each moment, so a day keeps its place when daylight saving starts or ends.
package calendar

import (
	"math"
	"regexp"
	"strconv"
	"time"

	"kulis/internal/jsx"
)

const (
	HourMs = 3600000.0
	DayMs  = 24 * HourMs
	// MaxMs is the largest |ms| a JS Date accepts.
	MaxMs = 8.64e15
)

// Zone tells the UTC offset of a moment. The zero value is the process's local time zone.
type Zone struct{ fixed *float64 }

// Fixed is a zone that is always `min` minutes east of UTC.
func Fixed(min float64) Zone { return Zone{&min} }

// IsFixed reports whether the offset is the same at every moment.
func (z Zone) IsFixed() bool { return z.fixed != nil }

func (z Zone) offsetMs(ts float64) float64 {
	if z.fixed != nil {
		return float64(*z.fixed * 60000)
	}
	if math.IsNaN(ts) {
		return 0
	}
	_, sec := time.UnixMilli(int64(math.Floor(math.Max(-MaxMs, math.Min(MaxMs, ts))))).In(time.Local).Zone()
	return float64(sec) * 1000
}

// OffsetMin is the UTC offset at ts in minutes, east positive.
func (z Zone) OffsetMin(ts float64) float64 {
	if z.fixed != nil {
		return *z.fixed
	}
	return math.Trunc(z.offsetMs(ts) / 60000)
}

// WallMs is ts moved by the offset at ts: floor(WallMs/DayMs) is the local day, the rest the time of day.
func (z Zone) WallMs(ts float64) float64 { return ts + z.offsetMs(ts) }

// Day is the local day of ts; ok=false for a time no date can hold.
func Day(ts float64) (day int64, ok bool) {
	if !jsx.IsFinite(ts) || math.Abs(ts) > MaxMs {
		return 0, false
	}
	return int64(math.Floor(Zone{}.WallMs(ts) / DayMs)), true
}

// Bounds returns the moments the local day of a valid ts starts (inclusive) and ends (exclusive).
func Bounds(ts float64) (start, end float64) {
	y, m, d := time.UnixMilli(int64(math.Floor(ts))).In(time.Local).Date()
	return jsx.LocalMidnight(y, m, d), jsx.LocalMidnight(y, m, d+1)
}

// Weekday is 0 for Sunday to 6 for Saturday.
func Weekday(day int64) int { return int((((day + 4) % 7) + 7) % 7) }

var reLabel = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// Label is new Date(day * DAY).toISOString().slice(0, 10).
func Label(day int64) string {
	t := time.UnixMilli(day * int64(DayMs)).UTC()
	y, m, d := t.Date()
	var b []byte
	if y >= 0 && y <= 9999 {
		b = strconv.AppendInt(b, int64(y)+10000, 10)[1:]
	} else {
		if y < 0 {
			b = append(b, '-')
			y = -y
		} else {
			b = append(b, '+')
		}
		b = strconv.AppendInt(b, int64(y)+1000000, 10)
		b = append(b[:1], b[2:]...)
	}
	b = append(b, '-', byte('0'+int(m)/10), byte('0'+int(m)%10), '-', byte('0'+d/10), byte('0'+d%10))
	if len(b) > 10 {
		b = b[:10]
	}
	return string(b)
}

// ParseLabel is the day of a YYYY-MM-DD label. V8 accepts days 1..31 in any month (rolling over), like time.Date.
func ParseLabel(label string) (int64, bool) {
	if !reLabel.MatchString(label) {
		return 0, false
	}
	y, _ := strconv.Atoi(label[0:4])
	m, _ := strconv.Atoi(label[5:7])
	d, _ := strconv.Atoi(label[8:10])
	if m < 1 || m > 12 || d < 1 || d > 31 {
		return 0, false
	}
	t := time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.UTC)
	return int64(math.Floor(float64(t.UnixMilli()) / DayMs)), true
}

// Window is a span of whole local days that ends today, by its number of days.
type Window int64

const (
	Today Window = 1
	Week  Window = 7
	Month Window = 30
)

// Windows are the spans the views show, shortest first.
var Windows = []Window{Today, Week, Month}

// Key is the window's name in payloads: today, d7 or d30.
func (w Window) Key() string {
	if w == Today {
		return "today"
	}
	return "d" + strconv.FormatInt(int64(w), 10)
}

// Query is the window's name in queries: today, 7d or 30d.
func (w Window) Query() string {
	if w == Today {
		return "today"
	}
	return strconv.FormatInt(int64(w), 10) + "d"
}

// ParseWindow reads a payload name (d7) or a query name (7d).
func ParseWindow(s string) (Window, bool) {
	for _, w := range Windows {
		if s == w.Key() || s == w.Query() {
			return w, true
		}
	}
	return 0, false
}

// First is the oldest day of the window.
func (w Window) First(today int64) int64 { return today - int64(w) + 1 }

// Includes reports whether day is in the window that ends today.
func (w Window) Includes(day, today int64) bool { return day >= w.First(today) && day <= today }
