package retry

import "testing"

func TestSchedule(t *testing.T) {
	const now, minute = 1e12, 60_000.0
	var s Schedule
	if !s.Due(now) {
		t.Fatal("a new schedule is due")
	}
	left := func() float64 { // whole minutes until it is due
		for m := 0.0; ; m++ {
			if s.Due(now + m*minute) {
				return m
			}
		}
	}
	for i, want := range []float64{10, 20, 40, 60, 60} {
		s.Fail(now, 10*minute, 60*minute, nil)
		if got := left(); got != want || s.Failures != i+1 {
			t.Fatalf("failure %d: %v minutes, want %v", s.Failures, got, want)
		}
	}
	after := 2 * 3600.0
	s.Fail(now, 10*minute, 60*minute, &after)
	if got := left(); got != 120 {
		t.Fatalf("Retry-After: %v", got)
	}
	short := 1.0
	s.Fail(now, 10*minute, 60*minute, &short)
	if got := left(); got != 60 {
		t.Fatalf("a short Retry-After: %v", got)
	}
	s.Wait(now, 5*minute)
	if got := left(); got != 5 || s.Failures != 7 {
		t.Fatalf("wait: %v, %d failures", got, s.Failures)
	}
	if !s.Due(now - minute) {
		t.Fatal("the clock stepped back: due")
	}
	s.OK(now, 5*minute)
	if got := left(); got != 5 || s.Failures != 0 {
		t.Fatalf("ok: %v, %d failures", got, s.Failures)
	}
}
