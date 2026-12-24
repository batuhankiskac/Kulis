package waste

import (
	"fmt"
	"testing"

	"kulis/internal/calendar"
)

// R98-D3: the row cap keeps the newest calls, not the ones that were read last: the first scan reads the newest files first.
// A call that is still counted is not counted again when its transcript is read again.
func TestRowCapKeepsNewestCalls(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }})
	add := func(n int, sid string, ts float64) {
		for n--; n >= 0; n-- {
			w.Observe(obs(func(o *Obs) {
				o.Key, o.Sid, o.Ts, o.ErrorStatus = fmt.Sprintf("%s-%d", sid, n), sid, ts+float64(n), i(500)
			}))
		}
	}
	add(3, "today", NOW-60000)
	add(20000, "old", NOW-20*calendar.DayMs)
	add(3, "today", NOW-60000)
	s := w.Snapshot(NOW)
	if got := win(s, "today")["failedCalls"]; got != 3 {
		t.Errorf("failed calls today: %v, want 3", got)
	}
	if got := win(s, "d30")["failedCalls"]; got != maxRows {
		t.Errorf("failed calls in 30 days: %v, want the cap %d", got, maxRows)
	}
}
