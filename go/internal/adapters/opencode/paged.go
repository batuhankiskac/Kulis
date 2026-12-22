package opencode

import (
	"database/sql"
	"math"
	"strconv"
	"strings"

	"kulis/internal/adapters/jv"
	"kulis/internal/jsx"
	"kulis/internal/safe"
)

// Compound-cursor paging for tables updated in place (opencode session/message/part, goose sessions).
//
// Cursor = (t, r): the time column and rowid of the last row delivered. A page is
//
//	WHERE (tcol, rowid) > (t, r) ORDER BY tcol, rowid LIMIT n
//
// so every read makes progress however many rows share one timestamp, nothing is skipped and nothing delivered
// is read again; a row whose time changes later sorts after the cursor again and is delivered once more.
// While the cursor time is recent (isRecent, GraceMs) the scan restarts at (t, 0) so a row written with the same
// timestamp but a lower rowid is still picked up; event keys are idempotent, so the bounded re-read is harmless.
// Reads go through safe.GuardTable and only columns safe.SafeColumns accepted (the secret denylist applies).
const (
	Page     = 1000
	MaxPages = 8
	GraceMs  = 5000
)

// JSNumber is JS Number(v) for a cursor or database value (NaN when not convertible).
func JSNumber(v any) float64 {
	switch x := v.(type) {
	case nil:
		return 0
	case float64:
		return x
	case int64:
		return float64(x)
	case int:
		return float64(x)
	case bool:
		if x {
			return 1
		}
		return 0
	case string:
		return jv.StrToNumber(x)
	}
	return math.NaN()
}

// NumOr0 is `Number(v) || 0`.
func NumOr0(v any) float64 {
	f := JSNumber(v)
	if math.IsNaN(f) {
		return 0
	}
	return f
}

// bindable reports whether node:sqlite could bind v as a parameter (numbers, strings, null).
func bindable(v any) bool {
	switch v.(type) {
	case nil, float64, int64, int, string, []byte, interface{ Bytes() []byte }:
		return true
	}
	return false
}

// ReadPaged reads up to MaxPages pages of table after the compound cursor (t, r), hands each row to each and returns
// the advanced cursor (unchanged when nothing was read). Rows are not kept: part rows carry whole tool outputs, so
// holding 8 pages of them cost hundreds of MB on a first read. Any error (denied table or column, query failure)
// aborts the whole read: the caller must then drop what each collected, like the JS throw.
func ReadPaged(db *sql.DB, table string, cols []string, tcol string, t any, r float64, adapterID string, isRecent func(any) bool, each func(safe.Row)) (nt any, nr float64, err error) {
	if err = safe.GuardTable(table, adapterID); err != nil {
		return t, r, err
	}
	okCols, err := safe.SafeColumns(db, table, adapterID)
	if err != nil {
		return t, r, err
	}
	ok := map[string]bool{}
	for _, c := range okCols {
		ok[c] = true
	}
	for _, c := range append(append([]string{}, cols...), tcol) {
		if !ok[c] {
			return t, r, &safe.DeniedError{Msg: "kulis: sqlite column denied: " + jsx.Head(c, 40)}
		}
	}
	if !bindable(t) {
		return t, r, &safe.DeniedError{Msg: "kulis: cursor value cannot be bound"}
	}
	bt := t
	if b, ok := t.(interface{ Bytes() []byte }); ok {
		bt = b.Bytes()
	}
	parts := make([]string, len(cols))
	for i, c := range cols {
		// Unary plus drops the declared type, so the driver returns the stored value (as node:sqlite does)
		// instead of converting a DATETIME column to time.Time.
		parts[i] = `+"` + c + `" AS "` + c + `"`
	}
	sel := ""
	if len(parts) > 0 {
		sel = ", " + strings.Join(parts, ", ")
	}
	q := `SELECT rowid AS _rowid` + sel + ` FROM "` + table + `" WHERE ("` + tcol + `", rowid) > (?, ?) ORDER BY "` + tcol + `", rowid LIMIT ?`
	ct, cr := bt, r
	if isRecent != nil && isRecent(t) {
		cr = 0
	}
	moved := false
	for i := 0; i < MaxPages; i++ {
		n, last, err := query(db, q, each, ct, cr, Page)
		if err != nil {
			return t, r, err
		}
		if n == 0 {
			break
		}
		ct = last[tcol]
		cr = NumOr0(last["_rowid"])
		moved = true
		if n < Page {
			break
		}
	}
	if !moved {
		// nothing new: keep the stored cursor exactly (the grace rewind must not lower it)
		return t, r, nil
	}
	return ct, cr, nil
}

// query streams the rows of one page to each; it returns their count and the last one.
func query(db *sql.DB, q string, each func(safe.Row), args ...any) (n int, last safe.Row, err error) {
	rs, err := db.Query(q, args...)
	if err != nil {
		return 0, nil, err
	}
	defer rs.Close()
	names, err := rs.Columns()
	if err != nil {
		return 0, nil, err
	}
	for rs.Next() {
		vals := make([]any, len(names))
		ptrs := make([]any, len(names))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rs.Scan(ptrs...); err != nil {
			return 0, nil, err
		}
		row := make(safe.Row, len(names))
		for i, c := range names {
			row[c] = vals[i]
		}
		each(row)
		n, last = n+1, row
	}
	return n, last, rs.Err()
}

// RowStr is kit.js str() of a database value: a non-empty string.
func RowStr(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok && s != ""
}

// JSString is String(v) / a template literal of a database value; present=false is JS undefined.
func JSString(v any, present bool) string {
	if !present {
		return "undefined"
	}
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return jv.NumStr(x)
	case []byte:
		// String(Uint8Array) joins the byte values with commas
		var sb strings.Builder
		for i, b := range x {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteString(strconv.Itoa(int(b)))
		}
		return sb.String()
	}
	return ""
}

// TsVal maps a database value to what kit.ToMs accepts (blobs are not timestamps).
func TsVal(v any) any {
	switch x := v.(type) {
	case string, float64, int64:
		return x
	}
	return nil
}

// JSONText is the JS json(s): JSON.parse(s) for a string value, nil otherwise or when it throws.
func JSONText(v any) jv.Raw {
	s, ok := v.(string)
	if !ok {
		return nil
	}
	b := []byte(s)
	if !jsonValid(b) {
		return nil
	}
	return jv.Of(b)
}
