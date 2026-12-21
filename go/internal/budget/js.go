package budget

import (
	"math"
	"strconv"
	"strings"
	"unicode"
)

// num is JS `typeof v === 'number' && Number.isFinite(v)` over a generic (JSON-decoded or Go-built) value.
func num(v any) (float64, bool) {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int:
		f = float64(x)
	case int64:
		f = float64(x)
	case int32:
		f = float64(x)
	case uint64:
		f = float64(x)
	case uint32:
		f = float64(x)
	case *float64:
		if x == nil {
			return 0, false
		}
		f = *x
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

// finite reports whether f is a finite number.
func finite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

// obj is JS isPlainObject for generic values.
func obj(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok && m != nil
}

// jsRound is Math.round (halves toward +Infinity).
func jsRound(x float64) float64 {
	if !finite(x) {
		return x
	}
	f := math.Floor(x)
	if x-f >= 0.5 {
		return f + 1
	}
	return f
}

func r2(x float64) float64 { return jsRound(float64(x*100)) / 100 }
func r6(x float64) float64 { return jsRound(float64(x*1e6)) / 1e6 }

// isJSSpace is the set String.prototype.trim removes (WhiteSpace + LineTerminator).
func isJSSpace(r rune) bool {
	if r == 0x85 {
		return false
	}
	return r == 0xFEFF || unicode.IsSpace(r)
}

func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

// jsNumber formats f the way JS String(number) does (shortest round-trip digits, JS exponent rules).
func jsNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	sign := ""
	if f < 0 {
		sign = "-"
		f = -f
	}
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, expS, _ := strings.Cut(e, "e")
	digits := strings.Replace(mant, ".", "", 1)
	x, _ := strconv.Atoi(expS)
	k := len(digits)
	n := x + 1
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	es := "+"
	if n-1 < 0 {
		es = "-"
	}
	m := digits[:1]
	if k > 1 {
		m += "." + digits[1:]
	}
	ex := n - 1
	if ex < 0 {
		ex = -ex
	}
	return sign + m + "e" + es + strconv.Itoa(ex)
}

// toFixed2 is Number.prototype.toFixed(2) for the money values used in alert text.
func toFixed2(x float64) string {
	if !finite(x) {
		return jsNumber(x)
	}
	if math.Abs(x) >= 1e21 {
		return jsNumber(x)
	}
	return strconv.FormatFloat(x, 'f', 2, 64)
}
