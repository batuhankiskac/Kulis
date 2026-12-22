// Package opencode ports src/adapters/opencode.js: OpenCode via its sqlite database, and the factory used by the
// kilo adapter (Kilo Code v7 is an OpenCode fork with the same schema in kilo.db).
//
// Confidence: FROM DOCS (read from the Drizzle schema files; no real database was opened).
// Source (read-only, opened read-only by the core): <XDG_DATA_HOME | ~/.local/share>/opencode/opencode.db
// (channel builds: opencode-<channel>.db). The pre-sqlite JSON tree (storage/...) is NOT read: such an install is
// reported as 'unknown-format'. Tables touched (safe.AdapterTables): session | session_v2, message, part.
//
// Two schema eras, chosen at runtime by looking for session_v2:
//   - v1 (session/message/part): usage from assistant message rows (key <id>:<sid>:msg:<messageId>), tool
//     activity from part rows with data.type 'tool'.
//   - v2 (session_v2): the session row carries cumulative token columns and cost plus model JSON; one
//     replace-by-key usage event <id>:<sid>:agg. Never both for one db, so nothing double counts.
//
// Rows are updated in place, so reads use the compound (time_updated, rowid) cursor of ReadPaged; event keys make
// re-delivery idempotent. session.parent_id is OpenCode's own child-session link. Reasoning tokens count as output.
package opencode

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "opencode"

func jsonValid(b []byte) bool { return json.Valid(b) }

// Config is the JS createOpenCodeAdapter options.
type Config struct {
	ID, Label, Color, DBStem string
	// ExtraDetect is consulted when no database exists; ok=false is JS undefined.
	ExtraDetect func(env adapters.Env) (adapters.Detect, bool)
	// ExtraDiscover lists legacy file refs (kilo task files); nil = none.
	ExtraDiscover func(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef
}

// Adapter is an OpenCode-schema adapter (implements adapters.Adapter and adapters.SQLite).
type Adapter struct {
	c    Config
	dbRe *regexp.Regexp
}

var _ adapters.SQLite = (*Adapter)(nil)

// asciiFold builds a case-insensitive ASCII-only pattern for s (JS /i without the u flag does not fold the
// Kelvin sign or the long s into ASCII letters, Go (?i) would).
func asciiFold(s string) string {
	var sb strings.Builder
	for _, c := range s {
		lo, up := strings.ToLower(string(c)), strings.ToUpper(string(c))
		if c < 0x80 && lo != up {
			sb.WriteString("[" + lo + up + "]")
		} else {
			sb.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	return sb.String()
}

// NewAdapter builds an OpenCode-schema adapter (JS createOpenCodeAdapter).
func NewAdapter(c Config) *Adapter {
	return &Adapter{c: c, dbRe: regexp.MustCompile(`^` + asciiFold(c.DBStem) + `(-[a-zA-Z0-9]+)?\.[dD][bB]$`)}
}

// New returns the OpenCode adapter.
func New() adapters.Adapter {
	return NewAdapter(Config{ID: ID, Label: "OpenCode", Color: "#38bdf8", DBStem: "opencode"})
}

func (a *Adapter) dbFiles(env adapters.Env) (out []string) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	for _, root := range safe.AdapterRoots(a.c.ID, env) {
		if !safe.DirExists(root) {
			continue
		}
		ents, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, e := range ents {
			if a.dbRe.MatchString(e.Name()) {
				out = append(out, filepath.Join(root, e.Name()))
			}
		}
	}
	return out
}

func (a *Adapter) ID() string                      { return a.c.ID }
func (a *Adapter) Label() string                   { return a.c.Label }
func (a *Adapter) Color() string                   { return a.c.Color }
func (a *Adapter) Confidence() string              { return "from docs" }
func (a *Adapter) Roots(env adapters.Env) []string { return safe.AdapterRoots(a.c.ID, env) }

func (a *Adapter) Detect(env adapters.Env) (d adapters.Detect) {
	defer func() {
		if r := recover(); r != nil {
			d = adapters.Detect{State: "absent", Reason: "detect failed"}
		}
	}()
	if len(a.dbFiles(env)) > 0 {
		return adapters.Detect{State: "ok", Reason: a.c.DBStem + ".db present (schema read from source, not run against a real database) [from docs]"}
	}
	legacy := false
	for _, r := range safe.AdapterRoots(a.c.ID, env) {
		if safe.DirExists(filepath.Join(r, "storage")) {
			legacy = true
			break
		}
	}
	if a.c.ExtraDetect != nil {
		if x, ok := a.c.ExtraDetect(env); ok && x.State != "absent" {
			return x
		}
	}
	if legacy {
		return adapters.Detect{State: "unknown-format", Reason: "pre-sqlite JSON storage found; only the sqlite database is read [from docs]"}
	}
	return adapters.Detect{State: "absent", Reason: "no " + a.c.DBStem + ".db under the XDG data directory"}
}

// Discover lists only legacy extras (kilo task files); sessions come from sqlite.
func (a *Adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	if a.c.ExtraDiscover != nil {
		return a.c.ExtraDiscover(env, opts)
	}
	return nil
}

// Parse has no file refs of its own (kilo overrides it for legacy task files).
func (a *Adapter) Parse(adapters.SourceRef, []adapters.Record, *adapters.ParseCtx) []event.Event {
	return nil
}

// SQLitePaths lists the databases.
func (a *Adapter) SQLitePaths(env adapters.Env, _ float64) []string { return a.dbFiles(env) }

var argKeys = []string{"command", "filePath", "path", "pattern", "query", "url", "description", "prompt"}

func argSummary(i jv.Raw) string {
	if !i.IsObj() {
		return ""
	}
	m := i.Obj()
	for _, k := range argKeys {
		if s, ok := m.Get(k).Str(); ok && s != "" {
			return safe.Clip(s, 100)
		}
	}
	return ""
}

func str(r jv.Raw) (string, bool) {
	s, ok := r.Str()
	return s, ok && s != ""
}

func cursorField(c any, k string) any {
	switch x := c.(type) {
	case map[string]any:
		return x[k]
	case map[string]float64:
		if v, ok := x[k]; ok {
			return v
		}
	}
	return nil
}

func recentMs(t any) bool { return JSNumber(t) > jsx.NowMs()-GraceMs }

func toMs(v any) (float64, bool) { return kit.ToMs(TsVal(v)) }

func columnSet(db *sql.DB, table, id string) (map[string]bool, error) {
	cols, err := safe.SafeColumns(db, table, id)
	if err != nil {
		return nil, err
	}
	m := map[string]bool{}
	for _, c := range cols {
		m[c] = true
	}
	return m, nil
}

func filter(want []string, have map[string]bool) []string {
	var out []string
	for _, c := range want {
		if have[c] {
			out = append(out, c)
		}
	}
	return out
}

// SQLiteRead reads one bounded batch per table after the cursor {s,m,p,sq,mq,pq} (time + rowid per table).
// Busy/locked errors are returned (the registry retries); anything else (schema drift, a denied table) keeps
// what was collected so far.
func (a *Adapter) SQLiteRead(db *sql.DB, cursor any, _ string, _ int) (events []event.Event, next any, err error) {
	cur := map[string]float64{}
	for _, k := range []string{"s", "m", "p", "sq", "mq", "pq"} {
		cur[k] = NumOr0(cursorField(cursor, k))
	}
	out := func() map[string]any {
		m := make(map[string]any, len(cur))
		for k, v := range cur {
			m[k] = v
		}
		return m
	}
	defer func() {
		if r := recover(); r != nil {
			err = nil
		}
		next = out()
		if err != nil && !safe.IsBusyError(err) {
			err = nil
		}
	}()
	id := a.c.ID
	v2cols, err := safe.SafeColumns(db, "session_v2", id)
	if err != nil {
		return events, nil, err
	}
	v2 := len(v2cols) > 0
	stable := "session"
	if v2 {
		stable = "session_v2"
	}
	have, err := columnSet(db, stable, id)
	if err != nil {
		return events, nil, err
	}
	if !have["id"] {
		return events, nil, nil
	}
	cols := filter([]string{"id", "parent_id", "directory", "title", "time_created", "time_updated", "model", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"}, have)
	t, r, err := ReadPaged(db, stable, cols, "time_updated", cur["s"], cur["sq"], id, recentMs, func(row safe.Row) {
		events = sessionRow(events, id, row, v2)
	})
	if err != nil {
		return nil, nil, err
	}
	cur["s"], cur["sq"] = NumOr0(t), r
	if v2 {
		return events, nil, nil
	}
	mhave, err := columnSet(db, "message", id)
	if err != nil {
		return events, nil, err
	}
	mcols := filter([]string{"id", "session_id", "time_created", "time_updated", "data"}, mhave)
	if mhave["data"] && mhave["session_id"] {
		done := len(events)
		t, r, err := ReadPaged(db, "message", mcols, "time_updated", cur["m"], cur["mq"], id, recentMs, func(row safe.Row) {
			events = messageRow(events, id, row)
		})
		if err != nil {
			return events[:done], nil, err
		}
		cur["m"], cur["mq"] = NumOr0(t), r
	}
	phave, err := columnSet(db, "part", id)
	if err != nil {
		return events, nil, err
	}
	pcols := filter([]string{"id", "session_id", "time_updated", "data"}, phave)
	if phave["data"] && phave["session_id"] {
		done := len(events)
		t, r, err := ReadPaged(db, "part", pcols, "time_updated", cur["p"], cur["pq"], id, recentMs, func(row safe.Row) {
			events = partRow(events, id, row)
		})
		if err != nil {
			return events[:done], nil, err
		}
		cur["p"], cur["pq"] = NumOr0(t), r
	}
	return events, nil, nil
}

func sessionRow(events []event.Event, id string, r safe.Row, v2 bool) []event.Event {
	sid, ok := RowStr(r["id"])
	if !ok {
		return events
	}
	// never later than the last activity
	created, ok := toMs(r["time_created"])
	if !ok {
		created, ok = toMs(r["time_updated"])
	}
	if !ok {
		created = jsx.NowMs()
	}
	updated, ok := toMs(r["time_updated"])
	if !ok {
		updated = created
	}
	s := event.Event{Harness: id, SessionID: sid, Ts: created, Key: id + ":" + sid + ":session", Type: "session"}
	if p, ok := RowStr(r["parent_id"]); ok && p != sid {
		s.ParentSessionID = p
	}
	s.Cwd, _ = RowStr(r["directory"])
	if t, ok := RowStr(r["title"]); ok {
		s.Title = safe.Clip(t, 120)
	}
	events = append(events, s, event.Event{Harness: id, SessionID: sid, Ts: updated, Key: id + ":" + sid + ":touch", Type: "session"})
	if !v2 {
		return events
	}
	var model, provider string
	if mj := JSONText(r["model"]); mj.IsObj() {
		model, _ = str(mj.Get("id"))
		provider, _ = str(mj.Get("providerID"))
	}
	if model != "" {
		events = append(events, event.Event{Harness: id, SessionID: sid, Ts: updated, Key: id + ":" + sid + ":model", Type: "model", Model: model, Provider: provider})
	}
	tin := safe.CountAny(r["tokens_input"])
	tout := safe.CountAny(r["tokens_output"]) + safe.CountAny(r["tokens_reasoning"])
	cr, cw := safe.CountAny(r["tokens_cache_read"]), safe.CountAny(r["tokens_cache_write"])
	if tin != 0 || tout != 0 || cr != 0 || cw != 0 {
		events = append(events, event.Event{Harness: id, SessionID: sid, Ts: updated, Key: id + ":" + sid + ":agg", Type: "usage", Model: model, Provider: provider,
			Tokens: &event.Tokens{In: tin, Out: tout, CacheRead: cr, CacheWrite: cw}, ReportedCost: safe.CostAny(r["cost"])})
	}
	return events
}

func messageRow(events []event.Event, id string, r safe.Row) []event.Event {
	d := JSONText(r["data"])
	if !d.IsObj() {
		return events
	}
	m := d.Obj()
	if m.Get("role").S() != "assistant" || !m.Get("tokens").IsObj() {
		return events
	}
	t := m.Get("tokens").Obj()
	c := t.Get("cache").Obj() // not an object: every lookup is undefined, like {}
	ts, ok := 0.0, false
	if tm := m.Get("time"); tm.IsObj() {
		ts, ok = kit.ToMs(tm.Get("completed"))
	}
	if !ok {
		ts, ok = toMs(r["time_updated"])
	}
	if !ok {
		ts = jsx.NowMs()
	}
	sv, sok := r["session_id"]
	iv, iok := r["id"]
	sid := JSString(sv, sok)
	e := event.Event{Harness: id, SessionID: sid, Ts: ts, Key: id + ":" + sid + ":msg:" + JSString(iv, iok), Type: "usage"}
	e.Model, _ = str(m.Get("modelID"))
	e.Provider, _ = str(m.Get("providerID"))
	e.StopReason, _ = str(m.Get("finish"))
	e.Tokens = &event.Tokens{In: safe.CountRaw(t.Get("input")), Out: safe.CountRaw(t.Get("output")) + safe.CountRaw(t.Get("reasoning")), CacheRead: safe.CountRaw(c.Get("read")), CacheWrite: safe.CountRaw(c.Get("write"))}
	e.ReportedCost = safe.CostRaw(m.Get("cost"))
	return append(events, e)
}

func partRow(events []event.Event, id string, r safe.Row) []event.Event {
	d := JSONText(r["data"])
	if !d.IsObj() {
		return events
	}
	m := d.Obj()
	tool, ok := str(m.Get("tool"))
	if m.Get("type").S() != "tool" || !ok {
		return events
	}
	ts, ok := toMs(r["time_updated"])
	if !ok {
		ts = jsx.NowMs()
	}
	sv, sok := r["session_id"]
	sid := JSString(sv, sok)
	k, ok := str(m.Get("callID"))
	if !ok {
		iv, iok := r["id"]
		k = JSString(iv, iok)
	}
	var input jv.Raw
	if s := m.Get("state"); s.IsObj() {
		input = s.Get("input")
	}
	return append(events, event.Event{Harness: id, SessionID: sid, Ts: ts, Key: id + ":" + sid + ":tool:" + k, Type: "tool",
		Tool: &event.Tool{Name: tool, Summary: argSummary(input)}})
}
