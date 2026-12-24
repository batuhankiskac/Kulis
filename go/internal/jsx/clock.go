package jsx

import (
	"math"
	"time"
)

// NowMs is Date.now().
func NowMs() float64 { return float64(time.Now().UnixMilli()) }

// SafeNow is now(), or NaN when now is nil or panics.
func SafeNow(now func() float64) (t float64) {
	defer func() {
		if recover() != nil {
			t = math.NaN()
		}
	}()
	if now == nil {
		return math.NaN()
	}
	return now()
}

// NowOr is now(), or the real clock when now is nil, panics or gives no finite time.
func NowOr(now func() float64) float64 {
	if t := SafeNow(now); IsFinite(t) {
		return t
	}
	return NowMs()
}
