// Package retry: when the next try of a source is due.
package retry

import (
	"math"

	"kulis/internal/jsx"
)

// Schedule says when the next try of one source is due. Times are epoch ms; the zero value is due now. It has no lock:
// the owner guards it.
type Schedule struct {
	Failures  int // in a row
	next, set float64
}

// Due reports whether the next try may start. A wait that was set later than now means the clock stepped back: due.
func (s *Schedule) Due(now float64) bool { return !(s.next > now && s.set <= now) }

// Wait puts the next try no sooner than ms after now. Failures stay.
func (s *Schedule) Wait(now, ms float64) { s.set, s.next = now, now+ms }

// OK is a success: the next try is an interval away.
func (s *Schedule) OK(now, interval float64) {
	s.Failures = 0
	s.Wait(now, interval)
}

// Fail is a failure: the wait starts at start, doubles with every further failure up to max, and is never shorter than
// retryAfterS (seconds, nil = none).
func (s *Schedule) Fail(now, start, max float64, retryAfterS *float64) {
	s.Failures++
	wait := math.Min(float64(start*math.Pow(2, float64(s.Failures-1))), max)
	if retryAfterS != nil && jsx.IsFinite(*retryAfterS) {
		wait = math.Max(wait, float64(*retryAfterS*1000))
	}
	s.Wait(now, wait)
}
