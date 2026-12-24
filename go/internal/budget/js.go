package budget

import (
	"math"
	"strconv"

	"kulis/internal/jsx"
)

// toFixed2 is Number.prototype.toFixed(2) for the money values used in alert text.
func toFixed2(x float64) string {
	if !jsx.IsFinite(x) {
		return jsx.NumString(x)
	}
	if math.Abs(x) >= 1e21 {
		return jsx.NumString(x)
	}
	return strconv.FormatFloat(x, 'f', 2, 64)
}
