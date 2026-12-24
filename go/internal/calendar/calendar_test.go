package calendar

import (
	"math"
	"testing"
	"time"
)

func TestLabels(t *testing.T) {
	if Label(0) != "1970-01-01" {
		t.Fatal(Label(0))
	}
	d, ok := ParseLabel("2025-02-30")
	if !ok || Label(d) != "2025-03-02" {
		t.Fatal("ParseLabel rollover")
	}
	for _, s := range []string{"2025-13-01", "2025-1-1", "", "x2025-01-01"} {
		if _, ok := ParseLabel(s); ok {
			t.Fatal(s)
		}
	}
}

func TestDayFollowsDST(t *testing.T) {
	loc, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Skip("no time zone data: ", err)
	}
	old := time.Local
	defer func() { time.Local = old }()
	time.Local = loc
	for _, mon := range []time.Month{1, 7} {
		for _, hm := range [][2]int{{0, 0}, {0, 30}, {23, 59}} {
			ts := float64(time.Date(2025, mon, 10, hm[0], hm[1], 0, 0, loc).UnixMilli())
			day, ok := Day(ts)
			if want := time.Date(2025, mon, 10, 0, 0, 0, 0, time.UTC).Unix() / 86400; !ok || day != want {
				t.Errorf("month %d %v: day %d, want %d", mon, hm, day, want)
			}
		}
	}
	start, end := Bounds(float64(time.Date(2025, 3, 30, 12, 0, 0, 0, loc).UnixMilli()))
	if end-start != 23*HourMs {
		t.Errorf("the day that loses an hour lasts %v ms", end-start)
	}
	for _, bad := range []float64{math.NaN(), math.Inf(1), 9e15} {
		if _, ok := Day(bad); ok {
			t.Error(bad)
		}
	}
}

func TestWindows(t *testing.T) {
	for s, want := range map[string]Window{"today": Today, "d7": Week, "7d": Week, "d30": Month, "30d": Month} {
		if w, ok := ParseWindow(s); !ok || w != want {
			t.Error(s)
		}
	}
	if _, ok := ParseWindow("all"); ok {
		t.Error("all")
	}
	if !Week.Includes(94, 100) || Week.Includes(93, 100) || Week.Includes(101, 100) || Month.Key() != "d30" || Today.Key() != "today" || Month.Query() != "30d" || Today.Query() != "today" {
		t.Error("window bounds")
	}
}
