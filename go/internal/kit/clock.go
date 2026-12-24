package kit

import (
	"kulis/internal/jv"
	"kulis/internal/safe"
)

// Clock gives a record without a time the time of the record before it.
type Clock struct{ last float64 } // 0 = none yet: safe.ToMs gives no such time

// Last is the time of the last record, stamp when there was none.
func (c *Clock) Last(stamp float64) float64 {
	if c.last != 0 {
		return c.last
	}
	return stamp
}

// At is the time of the next record: the first of times that is valid, else Last.
func (c *Clock) At(stamp float64, times ...jv.Raw) float64 {
	c.last = c.Last(stamp)
	for _, r := range times {
		if t, ok := safe.ToMs(r); ok {
			c.last = t
			break
		}
	}
	return c.last
}
