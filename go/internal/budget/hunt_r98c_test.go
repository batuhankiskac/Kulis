package budget

import (
	"testing"

	"kulis/internal/jsx"
)

// R98-C3: a number beyond float64 drops that value only.
func TestHugeNumberKeepsTheConfig(t *testing.T) {
	v, err := jsx.ParseJSONText([]byte(`{"dailyUsd":1e999,"weeklyUsd":5}`))
	if err != nil {
		t.Fatal(err)
	}
	c, w := NormalizeConfig(v)
	if c.DailyUsd != nil || c.WeeklyUsd == nil || *c.WeeklyUsd != 5 {
		t.Fatalf("%+v %v", c, w)
	}
}
