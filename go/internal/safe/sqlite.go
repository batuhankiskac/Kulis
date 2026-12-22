package safe

import (
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"kulis/internal/jsx"
)

var (
	deniedTable  = regexp.MustCompile(`(?i)auth|cred|token|key|secret`)
	deniedColumn = regexp.MustCompile(`(?i)auth|cred|secret|passw|email|api_?key|access_?key|private|^token$|_token$|^refresh|^session_key$`)
	ident        = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

var allowedTables = map[string]bool{"model_usage": true, "usage_history": true}

// AdapterTables are the extra tables per adapter id (credential tables are never listed).
var AdapterTables = map[string][]string{
	"opencode": {"session", "session_v2", "message", "part"},
	"kilo":     {"session", "session_v2", "message", "part"},
	"goose":    {"sessions", "usage_ledger"},
	"agy":      {"gen_metadata", "steps"},
}

// Querier is what the guards need from a database handle (*sql.DB, *sql.Tx).
type Querier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

// GuardTable returns nil when the table may be read by adapterID ("" = global allowlist only).
func GuardTable(name, adapterID string) error {
	ok := allowedTables[name]
	if !ok && adapterID != "" {
		for _, t := range AdapterTables[adapterID] {
			if t == name {
				ok = true
			}
		}
	}
	if deniedTable.MatchString(name) || !ok {
		return denied("kulis: sqlite table denied: " + jsx.Head(name, 40))
	}
	return nil
}

// SafeColumns lists a guarded table's column names minus secret-looking ones (PRAGMA table_info only).
func SafeColumns(db Querier, table, adapterID string) ([]string, error) {
	if err := GuardTable(table, adapterID); err != nil {
		return nil, err
	}
	rows, err := db.Query(`PRAGMA table_info("` + table + `")`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	nameIdx := -1
	for i, c := range cols {
		if c == "name" {
			nameIdx = i
		}
	}
	var out []string
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		if nameIdx < 0 {
			continue
		}
		n := fmt.Sprint(vals[nameIdx])
		if b, ok := vals[nameIdx].([]byte); ok {
			n = string(b)
		}
		if ident.MatchString(n) && !deniedColumn.MatchString(n) {
			out = append(out, n)
		}
	}
	return out, rows.Err()
}

// SelectOpts are SafeSelect's options (JS {afterRowid, limit, adapterId}).
type SelectOpts struct {
	AfterRowid float64
	Limit      int // 0 = 1000; clamped to [1, 10000]
	AdapterID  string
}

// Row is one selected row: column name -> value (int64, float64, string, []byte or nil), plus "_rowid".
type Row map[string]any

func checkColumns(cols []string) error {
	for _, c := range cols {
		if !ident.MatchString(c) || deniedColumn.MatchString(c) {
			return denied("kulis: sqlite column denied: " + jsx.Head(c, 40))
		}
	}
	return nil
}

func clampLimit(n int) int {
	if n == 0 {
		n = 1000
	}
	if n < 1 {
		n = 1
	}
	if n > 10000 {
		n = 10000
	}
	return n
}

// colList renders the explicit column list. Each column is selected as `+"c" AS "c"`: unary plus is a no-op on
// every SQLite value but drops the declared type, so the driver hands back the stored text of a DATETIME column
// (as node:sqlite does) instead of converting it to a time.Time. The table prefix matters too: SQLite reads a bare
// "c" that names no column as the string 'c', so a renamed column would yield made-up rows instead of an error.
func colList(table string, cols []string) string {
	parts := make([]string, len(cols))
	for i, c := range cols {
		parts[i] = `+"` + table + `"."` + c + `" AS "` + c + `"`
	}
	return strings.Join(parts, ", ")
}

func scanRows(rows *sql.Rows) ([]Row, error) {
	defer rows.Close()
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []Row
	for rows.Next() {
		vals := make([]any, len(names))
		ptrs := make([]any, len(names))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		r := make(Row, len(names))
		for i, n := range names {
			r[n] = vals[i]
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// SafeSelect selects explicit columns from a guarded table incrementally by rowid (never SELECT *).
func SafeSelect(db Querier, table string, columns []string, o SelectOpts) ([]Row, error) {
	if err := GuardTable(table, o.AdapterID); err != nil {
		return nil, err
	}
	if len(columns) == 0 {
		return nil, denied("kulis: safeSelect needs an explicit column list")
	}
	if err := checkColumns(columns); err != nil {
		return nil, err
	}
	q := `SELECT rowid AS _rowid, ` + colList(table, columns) + ` FROM "` + table + `" WHERE rowid > ? ORDER BY rowid LIMIT ?`
	rows, err := db.Query(q, o.AfterRowid, clampLimit(o.Limit))
	if err != nil {
		return nil, err
	}
	return scanRows(rows)
}

// SafeSelectSince returns rows whose sinceColumn >= since, oldest first (tables updated in place).
func SafeSelectSince(db Querier, table string, columns []string, sinceColumn string, since any, o SelectOpts) ([]Row, error) {
	if err := GuardTable(table, o.AdapterID); err != nil {
		return nil, err
	}
	if err := checkColumns(append(append([]string{}, columns...), sinceColumn)); err != nil {
		return nil, err
	}
	if len(columns) == 0 {
		return nil, denied("kulis: safeSelectSince needs an explicit column list")
	}
	if since == nil {
		since = 0
	}
	q := `SELECT rowid AS _rowid, ` + colList(table, columns) + ` FROM "` + table + `" WHERE "` + table + `"."` + sinceColumn + `" >= ? ORDER BY "` + table + `"."` + sinceColumn + `", rowid LIMIT ?`
	rows, err := db.Query(q, since, clampLimit(o.Limit))
	if err != nil {
		return nil, err
	}
	return scanRows(rows)
}

var busyRe = regexp.MustCompile(`(?i)database (table )?is (locked|busy)|SQLITE_(BUSY|LOCKED)`)

// IsBusyError is true for transient SQLITE_BUSY/LOCKED errors (as opposed to a missing/corrupt db).
func IsBusyError(err error) bool {
	if err == nil {
		return false
	}
	var coded interface{ Code() int }
	if errors.As(err, &coded) {
		c := coded.Code() & 0xff
		if c == 5 || c == 6 {
			return true
		}
	}
	return busyRe.MatchString(err.Error())
}
