package safe

import "math"

// MaxTokens and MaxCostUSD keep per-record values (and their integer sums) far below 2^53.
const (
	MaxTokens  = 1e12
	MaxCostUSD = 1e6
)

// SafeCount is a token counter from an untrusted number: a finite integer in [0, MaxTokens].
func SafeCount(v float64) int64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0
	}
	return int64(math.Min(math.Trunc(v), MaxTokens))
}

// SafeCost is an agent-reported cost in USD: a finite number in [0, MaxCostUSD], else nil (= not reported).
func SafeCost(v *float64) *float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v < 0 {
		return nil
	}
	c := math.Min(*v, MaxCostUSD)
	return &c
}
