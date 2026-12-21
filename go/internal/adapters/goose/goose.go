// Package goose ports src/adapters/goose.js: Goose via its sqlite session store.
//
// Confidence: FROM DOCS (read from session_manager.rs and config/paths.rs at v1.62; no real database was opened).
// Source (read-only, opened read-only by the core): <XDG_DATA_HOME | ~/.local/share>/goose/sessions/sessions.db
// (also <GOOSE_PATH_ROOT>/data/sessions). Never read: config.yaml / secrets.yaml, the sessions columns
// recipe_json, user_recipe_values_json, extension_data, system_prompt_*, and the messages table.
// Tables touched (safe.AdapterTables): sessions, usage_ledger.
//   - sessions: id, name, working_dir, created_at/updated_at (TEXT 'YYYY-MM-DD HH:MM:SS' in UTC), session_type,
//     parent_session_id (Goose's own explicit link), provider_name, model_config_json, accumulated_* totals.
//   - usage_ledger: append-only per-call rows. When the table exists it is the only token source (rowid cursor,
//     key <id>:<sid>:ledger:<rowid>); otherwise the accumulated_* totals become ONE replace-by-key event
//     <id>:<sid>:agg. Never both.
//
// Sessions are updated in place and re-read through the compound (updated_at, rowid) cursor (opencode.ReadPaged).
package goose

import (
	"database/sql"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/adapters/opencode"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "goose"

const page = 1000

var (
	digitsRe = regexp.MustCompile(`^[` + jv.SpaceClass + `]*\d+(\.\d+)?[` + jv.SpaceClass + `]*$`)
	zoneRe   = regexp.MustCompile(`[zZ]|[+-]\d\d:?\d\d$`)
)

// UtcMs reads Goose's naive UTC text (datetime('now')) as UTC; Date.parse would read it as local time.
func UtcMs(v any) (float64, bool) {
	switch x := v.(type) {
	case float64, int64:
		return kit.ToMs(x)
	case string:
		if x == "" {
			return 0, false
		}
		if digitsRe.MatchString(x) {
			return kit.ToMs(jv.Trim(x)) // epoch digits stored as TEXT
		}
		if zoneRe.MatchString(x) {
			return kit.ToMs(x)
		}
		return kit.ToMs(strings.Replace(x, " ", "T", 1) + "Z")
	}
	return 0, false
}

func dbFiles(env adapters.Env) (out []string) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	for _, root := range safe.AdapterRoots(ID, env) {
		p := filepath.Join(root, "sessions.db")
		if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
			out = append(out, p)
		}
	}
	return out
}

type adapter struct{}

var _ adapters.SQLite = adapter{}

// New returns the Goose adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string                      { return ID }
func (adapter) Label() string                   { return "Goose" }
func (adapter) Color() string                   { return "#94a3b8" }
func (adapter) Confidence() string              { return "from docs" }
func (adapter) Roots(env adapters.Env) []string { return safe.AdapterRoots(ID, env) }

func (adapter) Detect(env adapters.Env) adapters.Detect {
	if len(dbFiles(env)) > 0 {
		return adapters.Detect{State: "ok", Reason: "sessions.db present (schema read from source, not run against a real database) [from docs]"}
	}
	return adapters.Detect{State: "absent", Reason: "no goose/sessions/sessions.db under the XDG data directory"}
}

func (adapter) Discover(adapters.Env, adapters.DiscoverOpts) []adapters.SourceRef { return nil }
func (adapter) Parse(adapters.SourceRef, []adapters.Record, *adapters.ParseCtx) []event.Event {
	return nil
}

// SQLitePaths lists the session databases.
func (adapter) SQLitePaths(env adapters.Env, _ float64) []string { return dbFiles(env) }

// JSBytes is a blob cursor value: bound as a blob on the next read (like the Uint8Array the JS keeps) and
// serialised the way JSON.stringify writes a Uint8Array ({"0":b0,"1":b1,...}).
type JSBytes []byte

// MarshalJSON writes the Uint8Array JSON form.
func (b JSBytes) MarshalJSON() ([]byte, error) {
	m := make(map[string]int, len(b))
	for i, c := range b {
		m[strconv.Itoa(i)] = int(c)
	}
	return json.Marshal(m)
}

func cursorField(c any, k string) any {
	if m, ok := c.(map[string]any); ok {
		return m[k]
	}
	return nil
}

// truthy is JS truthiness of a cursor value.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	case int64:
		return x != 0
	case int:
		return x != 0
	}
	return true
}

func clip(v any, n int) (string, bool) {
	s, ok := opencode.RowStr(v)
	if !ok {
		return "", false
	}
	return safe.Clip(s, n), true
}

// SQLiteRead reads sessions after the compound cursor and the ledger after its rowid cursor {s, l, sq}.
// Busy/locked errors are returned (the registry retries); anything else keeps what was collected.
func (adapter) SQLiteRead(db *sql.DB, cursor any, _ string, _ int) (events []event.Event, next any, err error) {
	var s any = ""
	if v := cursorField(cursor, "s"); truthy(v) {
		s = v
	}
	l := opencode.NumOr0(cursorField(cursor, "l"))
	sq := opencode.NumOr0(cursorField(cursor, "sq"))
	defer func() {
		if r := recover(); r != nil {
			err = nil
		}
		next = map[string]any{"s": s, "l": l, "sq": sq}
		if err != nil && !safe.IsBusyError(err) {
			err = nil
		}
	}()
	scols, err := safe.SafeColumns(db, "sessions", ID)
	if err != nil {
		return events, nil, err
	}
	have := map[string]bool{}
	for _, c := range scols {
		have[c] = true
	}
	if !have["id"] {
		return events, nil, nil
	}
	lcols, err := safe.SafeColumns(db, "usage_ledger", ID)
	if err != nil {
		return events, nil, err
	}
	lhave := map[string]bool{}
	for _, c := range lcols {
		lhave[c] = true
	}
	var ledgerCols []string
	for _, c := range []string{"session_id", "created_timestamp", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost"} {
		if lhave[c] {
			ledgerCols = append(ledgerCols, c)
		}
	}
	hasLedger := lhave["session_id"] && lhave["input_tokens"]
	var cols []string
	for _, c := range []string{"id", "name", "working_dir", "created_at", "updated_at", "session_type", "parent_session_id", "provider_name", "model_config_json", "accumulated_input_tokens", "accumulated_output_tokens", "accumulated_cache_read_tokens", "accumulated_cache_write_tokens", "accumulated_cost"} {
		if have[c] {
			cols = append(cols, c)
		}
	}
	isRecent := func(t any) bool {
		m, ok := UtcMs(t)
		return ok && m > jsx.NowMs()-opencode.GraceMs
	}
	rows, t, r, err := opencode.ReadPaged(db, "sessions", cols, "updated_at", s, sq, ID, isRecent)
	if err != nil {
		return events, nil, err
	}
	for _, row := range rows {
		events = sessionRow(events, row, hasLedger)
	}
	if b, ok := t.([]byte); ok {
		t = JSBytes(b)
	}
	s, sq = t, r
	if !hasLedger {
		return events, nil, nil
	}
	for i := 0; i < 8; i++ {
		rows, err := safe.SafeSelect(db, "usage_ledger", ledgerCols, safe.SelectOpts{AfterRowid: l, Limit: page, AdapterID: ID})
		if err != nil {
			return events, nil, err
		}
		for _, row := range rows {
			l = math.Max(l, opencode.NumOr0(row["_rowid"]))
			sid, ok := opencode.RowStr(row["session_id"])
			if !ok {
				continue
			}
			ts, ok := UtcMs(row["created_timestamp"])
			if !ok {
				ts = jsx.NowMs()
			}
			rv, rok := row["_rowid"]
			e := event.Event{Harness: ID, SessionID: sid, Ts: ts, Key: ID + ":" + sid + ":ledger:" + opencode.JSString(rv, rok), Type: "usage"}
			e.Model, _ = clip(row["model"], 120)
			e.Tokens = &event.Tokens{In: safe.CountAny(row["input_tokens"]), Out: safe.CountAny(row["output_tokens"]), CacheRead: safe.CountAny(row["cache_read_tokens"]), CacheWrite: safe.CountAny(row["cache_write_tokens"])}
			e.ReportedCost = safe.CostAny(row["cost"])
			events = append(events, e)
		}
		if len(rows) < page {
			break
		}
	}
	return events, nil, nil
}

func sessionRow(events []event.Event, r safe.Row, hasLedger bool) []event.Event {
	sid, ok := opencode.RowStr(r["id"])
	if !ok {
		return events
	}
	// A missing created_at falls back to updated_at (stable across re-reads), now() only when both are absent.
	created, ok := UtcMs(r["created_at"])
	if !ok {
		created, ok = UtcMs(r["updated_at"])
	}
	if !ok {
		created = jsx.NowMs()
	}
	updated, ok := UtcMs(r["updated_at"])
	if !ok {
		updated = created
	}
	var model string
	if mc := opencode.JSONText(r["model_config_json"]); mc.IsObj() {
		if m, ok := mc.Get("model_name").Str(); ok && m != "" {
			model = safe.Clip(m, 120)
		}
	}
	provider, _ := clip(r["provider_name"], 64)
	s := event.Event{Harness: ID, SessionID: sid, Ts: created, Key: ID + ":" + sid + ":session", Type: "session"}
	if p, ok := opencode.RowStr(r["parent_session_id"]); ok && p != sid {
		s.ParentSessionID = p
	}
	if wd, ok := opencode.RowStr(r["working_dir"]); ok && jsx.Len(wd) <= 4096 {
		s.Cwd = wd
	}
	s.Title, _ = clip(r["name"], 120)
	events = append(events, s, event.Event{Harness: ID, SessionID: sid, Ts: updated, Key: ID + ":" + sid + ":touch", Type: "session"})
	if model != "" {
		events = append(events, event.Event{Harness: ID, SessionID: sid, Ts: updated, Key: ID + ":" + sid + ":model", Type: "model", Model: model, Provider: provider})
	}
	if !hasLedger {
		t := event.Tokens{In: safe.CountAny(r["accumulated_input_tokens"]), Out: safe.CountAny(r["accumulated_output_tokens"]), CacheRead: safe.CountAny(r["accumulated_cache_read_tokens"]), CacheWrite: safe.CountAny(r["accumulated_cache_write_tokens"])}
		if t.In != 0 || t.Out != 0 || t.CacheRead != 0 || t.CacheWrite != 0 {
			events = append(events, event.Event{Harness: ID, SessionID: sid, Ts: updated, Key: ID + ":" + sid + ":agg", Type: "usage", Model: model, Provider: provider, Tokens: &t, ReportedCost: safe.CostAny(r["accumulated_cost"])})
		}
	}
	return events
}

// Bytes returns the blob for binding.
func (b JSBytes) Bytes() []byte { return b }
