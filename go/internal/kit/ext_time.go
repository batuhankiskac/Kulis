package kit

import (
	"regexp"
	"strings"

	"kulis/internal/adapters/jv"
	"kulis/internal/safe"
)

// sqlNaive is SQLite's datetime('now') text ("2026-01-01 10:00:00[.sss]", no zone), which is UTC.
var sqlNaive = regexp.MustCompile(`^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d(\.\d+)?)?$`)

// ToMs converts a value to epoch ms, including its SQL_NAIVE rule (naive SQLite datetime text is UTC, not local time).
// safe.ToMs alone reads such text as local time; this wrapper applies the rule first, so it stays correct
// whether or not safe.ToMs gains the rule itself. v is what safe.ToMs accepts (jv.Raw, string, numbers, nil).
func ToMs(v any) (float64, bool) {
	var s string
	switch x := v.(type) {
	case jv.Raw:
		str, ok := x.Str()
		if !ok {
			return safe.ToMs(v)
		}
		s = str
	case string:
		s = x
	default:
		return safe.ToMs(v)
	}
	if sqlNaive.MatchString(s) {
		s = strings.Replace(s, " ", "T", 1) + "Z"
	}
	return safe.ToMs(s)
}
