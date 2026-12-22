package budget

import "testing"

// R98-C3: a number beyond float64 drops that value only.
func TestHugeNumberKeepsTheConfig(t *testing.T) {
	c, w := NormalizeConfig(`{"dailyUsd":1e999,"weeklyUsd":5}`)
	if c.DailyUsd != nil || c.WeeklyUsd == nil || *c.WeeklyUsd != 5 {
		t.Fatalf("%+v %v", c, w)
	}
}
