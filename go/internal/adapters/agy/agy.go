// Package agy ports src/adapters/agy.js: the Antigravity CLI adapter. mtime liveness plus read-only
// model/token/parent data decoded from the per-conversation sqlite databases (structure verified, protobuf field
// meaning inferred; every decode failure degrades silently).
//
// Source (read-only): ~/.gemini/antigravity/conversations/<cascade uuid>.db (+ -wal) and brain/<uuid>/ (mtime only).
// Only steps(idx, step_type, status, metadata) and gen_metadata(idx, data) are read; step_payload never is.
//   - steps.metadata: field 1 {seconds,nanos} = creation time; for step_type 15 (a model response) field 8 =
//     completion time and field 9 = usage {2: input, 3: output, 4: cache write, 5: cache read}.
//   - gen_metadata row k belongs to the k-th step_type-15 step; field 1.19 = model name, field 1.20 = {key,value}
//     strings incl. root_cascade_id (a differing value is reported as an INFERRED parent link).
//
// One usage event per model-response step (agy:<cascade>:step:<idx>); the cursor only advances past completed
// (status 3) steps so in-flight steps are re-read.
package agy

import (
	"database/sql"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "agy"

var (
	uuidRe   = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)
	convDB   = regexp.MustCompile(`(?i)^[0-9a-f-]{36}\.db$`)
	convFile = regexp.MustCompile(`(?i)^([0-9a-f-]{36})\.db(-wal)?$`)
	dbExt    = regexp.MustCompile(`\.db(-wal)?$`)
)

func base(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".gemini", "antigravity")
}

// mtimeOf is fs.statSync(p).mtimeMs (follows links); ok=false when the stat fails.
func mtimeOf(p string) (float64, bool) {
	if p == "" {
		return 0, false
	}
	fi, err := os.Stat(p)
	if err != nil {
		return 0, false
	}
	return nodeMtimeMs(fi), true
}

// nodeMtimeMs is Node's stat.mtimeMs (sec * 1e3 + nsec / 1e6, which can differ from UnixNano / 1e6 in the last bit).
func nodeMtimeMs(fi os.FileInfo) float64 {
	t := fi.ModTime()
	return float64(float64(t.Unix())*1e3) + float64(t.Nanosecond())/1e6
}

// walMtimeOf is mtimeOf of a database's -wal file. An empty one tells nothing about the conversation: SQLite creates
// it for any reader, Kulis included, so its time is when somebody looked (R99-C1).
func walMtimeOf(p string) (float64, bool) {
	fi, err := os.Stat(p)
	if err != nil || fi.Size() == 0 {
		return 0, false
	}
	return nodeMtimeMs(fi), true
}

type adapter struct{}

// New returns the agy adapter.
func New() adapters.Adapter { return adapter{} }

var _ adapters.SQLite = adapter{}

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "Antigravity" }
func (adapter) Color() string      { return "#4285f4" }
func (adapter) Confidence() string { return "verified (structure); field meaning inferred" }

func (adapter) Roots(env adapters.Env) []string {
	b := base(env)
	if b == "" {
		return []string{}
	}
	return []string{filepath.Join(b, "conversations"), filepath.Join(b, "brain")}
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	b := base(env)
	if b == "" || !safe.DirExists(b) {
		return adapters.Detect{State: "absent", Reason: "no ~/.gemini/antigravity directory"}
	}
	if !safe.DirExists(filepath.Join(b, "conversations")) && !safe.DirExists(filepath.Join(b, "brain")) {
		return adapters.Detect{State: "absent", Reason: "no conversations/ or brain/ directory"}
	}
	return adapters.Detect{State: "ok", Reason: "conversation databases decoded read-only; protobuf field meaning is inferred, not documented [verified structure]"}
}

type cand struct {
	uuid string
	path string
	m    float64
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) (out []adapters.SourceRef) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	b := base(env)
	if b == "" {
		return nil
	}
	minM := safe.CutoffMs(kit.SinceOf(opts), kit.NowOf(env))
	maxFiles := opts.MaxFiles
	if maxFiles == 0 {
		maxFiles = 20000
	}
	// uuid -> newest candidate, in first-offer order (JS Map).
	var best []cand
	idx := map[string]int{}
	offer := func(uuid, p string) {
		stat := mtimeOf
		if strings.HasSuffix(p, ".db-wal") {
			stat = walMtimeOf
		}
		m, ok := stat(p)
		if !ok {
			return
		}
		if i, seen := idx[uuid]; seen {
			if m > best[i].m {
				best[i].path, best[i].m = p, m
			}
			return
		}
		idx[uuid] = len(best)
		best = append(best, cand{uuid, p, m})
	}
	conv := filepath.Join(b, "conversations")
	if safe.DirExists(conv) {
		if entries, err := safe.ReadDir(conv); err == nil {
			for _, e := range entries {
				if m := convFile.FindStringSubmatch(e.Name()); m != nil {
					offer(m[1], filepath.Join(conv, e.Name()))
				}
			}
		}
	}
	brain := filepath.Join(b, "brain")
	if safe.DirExists(brain) {
		if entries, err := safe.ReadDir(brain); err == nil {
			for _, e := range entries {
				if !e.IsDir() || e.Type()&os.ModeSymlink != 0 || !uuidRe.MatchString(e.Name()) {
					continue
				}
				dir := filepath.Join(brain, e.Name())
				offer(e.Name(), dir)
				if kids, err := safe.ReadDir(dir); err == nil {
					if len(kids) > 200 {
						kids = kids[:200]
					}
					for _, c := range kids {
						offer(e.Name(), filepath.Join(dir, c.Name()))
					}
				}
			}
		}
	}
	var keep []cand
	for _, c := range best {
		if c.m >= minM {
			keep = append(keep, c)
		}
	}
	sort.SliceStable(keep, func(i, j int) bool { return keep[i].m > keep[j].m })
	if len(keep) > maxFiles {
		keep = keep[:maxFiles]
	}
	out = make([]adapters.SourceRef, 0, len(keep))
	for _, c := range keep {
		out = append(out, adapters.SourceRef{AdapterID: ID, Path: c.path, Kind: "mtime", SessionHint: c.uuid})
	}
	return out
}

// baseName is Node's path.basename on the host (kit.Basename).
func baseName(p string) string { return kit.Basename(p) }

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	if ctx == nil {
		ctx = &adapters.ParseCtx{}
	}
	hint := ref.SessionHint
	if hint == "" {
		p := ref.Path
		if p == "" {
			p = "unknown"
		}
		hint = dbExt.ReplaceAllString(baseName(p), "")
	}
	ts := ctx.MtimeMs
	if ts == 0 {
		ts = ctx.Now
	}
	if ts == 0 {
		ts = jsx.NowMs()
	}
	if ctx.FileState != nil && len(records) > 0 {
		ctx.FileState.Unknown += len(records) // agy never has parsed records
	}
	return []event.Event{{Key: ID + ":" + hint + ":mtime", Harness: ID, SessionID: hint, Ts: ts, Type: "session"}}
}

// ---------------------------------------------------------------- sqlite source

// SQLitePaths lists the conversation databases changed (db or its WAL) since cutoff.
func (adapter) SQLitePaths(env adapters.Env, cutoff float64) (out []string) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	b := base(env)
	if b == "" {
		return nil
	}
	conv := filepath.Join(b, "conversations")
	if !safe.DirExists(conv) {
		return nil
	}
	entries, err := safe.ReadDir(conv)
	if err != nil {
		return nil
	}
	for _, e := range entries {
		if !convDB.MatchString(e.Name()) {
			continue
		}
		p := filepath.Join(conv, e.Name())
		m, _ := mtimeOf(p)
		w, _ := walMtimeOf(p + "-wal")
		if m >= cutoff || w >= cutoff {
			out = append(out, p)
		}
	}
	return out
}

// Cursor is the read position: Step = last completed steps.idx (-1 = nothing read), N = model-response steps
// consumed (= gen_metadata rows), Parent = the root cascade id once known (HasParent false = not looked up yet;
// "" with HasParent = none). It marshals to the JS cursor {step, n, parent}.
type Cursor struct {
	Step      float64
	N         float64
	Parent    string
	HasParent bool
}

// MarshalJSON writes the JS shape: parent is left out while unknown and null when there is none.
func (c Cursor) MarshalJSON() ([]byte, error) {
	s := `{"step":` + jv.NumStr(c.Step) + `,"n":` + jv.NumStr(c.N)
	if c.HasParent {
		if c.Parent == "" {
			s += `,"parent":null`
		} else {
			b, _ := jsonString(c.Parent)
			s += `,"parent":` + b
		}
	}
	return []byte(s + "}"), nil
}

// cursorOf reads a cursor given back by the core: this package's Cursor, or its JSON round trip (map).
func cursorOf(c any) Cursor {
	cur := Cursor{Step: -1}
	switch x := c.(type) {
	case Cursor:
		return x
	case *Cursor:
		if x != nil {
			return *x
		}
	case map[string]any:
		if v, ok := x["step"]; ok {
			n := jsNumber(v)
			if math.IsNaN(n) || math.IsInf(n, 0) {
				n = -1
			}
			cur.Step = n
		}
		if n := jsNumber(x["n"]); !math.IsNaN(n) && n != 0 {
			cur.N = n
		}
		if v, ok := x["parent"]; ok {
			cur.HasParent = true
			switch p := v.(type) {
			case string:
				cur.Parent = p
			case nil:
			default:
				// A non-string parent is truthy in JS only when it is; treat it as unknown text.
				cur.Parent = jsString(p)
			}
		}
	}
	return cur
}

func jsNumber(v any) float64 {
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

func jsString(v any) string {
	switch x := v.(type) {
	case float64:
		return jv.NumStr(x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	}
	return ""
}

func rowNum(v any) float64 {
	switch x := v.(type) {
	case []byte:
		// Number(Uint8Array) is Number of its comma-joined byte values.
		parts := make([]string, len(x))
		for i, c := range x {
			parts[i] = jv.NumStr(float64(c))
		}
		return jv.StrToNumber(strings.Join(parts, ","))
	}
	return jsNumber(v)
}

type respStep struct {
	idx float64
	md  fields
	has bool
}

// SQLiteRead reads one bounded batch of completed steps after the cursor. Busy/locked errors are returned so the
// registry retries; any other failure (unknown schema, corrupt blobs) keeps the mtime-only behaviour.
func (adapter) SQLiteRead(db *sql.DB, cursor any, dbPath string, _ int) (events []event.Event, next any, err error) {
	cur := cursorOf(cursor)
	orig := cur
	cid := strings.TrimSuffix(baseName(dbPath), ".db")
	dbMtime, _ := mtimeOf(dbPath) // fallback timestamp: never now, which would fake live activity
	defer func() {
		if r := recover(); r != nil {
			err = nil
			next = cur
		}
		if err != nil {
			if safe.IsBusyError(err) {
				next = orig
				return
			}
			err = nil
		}
		next = cur
	}()
	rows, err := safe.SafeSelect(db, "steps", []string{"idx", "step_type", "status", "metadata"}, safe.SelectOpts{AfterRowid: cur.Step, Limit: 500, AdapterID: ID})
	if err != nil {
		return nil, nil, err
	}
	var resp []respStep
	lastDone := cur.Step
	for _, r := range rows {
		isResp := rowNum(r["step_type"]) == 15
		if isResp && rowNum(r["status"]) != 3 {
			break // in flight: re-read next scan
		}
		lastDone = rowNum(r["idx"])
		// Every response step holds a gen_metadata ordinal, even one whose metadata blob is missing (R66-01).
		if isResp {
			s := respStep{idx: lastDone}
			if b, ok := r["metadata"].([]byte); ok {
				s.md, s.has = pbFields(b), true
			}
			resp = append(resp, s)
		}
	}
	var gens []safe.Row
	if len(resp) > 0 {
		gens, err = safe.SafeSelect(db, "gen_metadata", []string{"idx", "data"}, safe.SelectOpts{AfterRowid: cur.N - 1, Limit: len(resp), AdapterID: ID})
		if err != nil {
			return nil, nil, err
		}
	}
	for k, s := range resp {
		var g fields
		hasG := false
		if k < len(gens) {
			if b, ok := gens[k]["data"].([]byte); ok {
				g, hasG = pbFields(b).sub(1)
			}
		}
		model, _ := g.text(19)
		if hasG && !cur.HasParent {
			for _, f := range g {
				if f.num != 20 || !f.isBytes {
					continue
				}
				kv := pbFields(f.bytes)
				if t, _ := kv.text(1); t == "root_cascade_id" {
					v, _ := kv.text(2)
					cur.Parent, cur.HasParent = v, true
				}
			}
		}
		var u fields
		hasU := false
		if s.has {
			u, hasU = s.md.sub(9)
		}
		ts := dbMtime
		if s.has {
			if t, ok := tsAt(s.md, 8); ok {
				ts = t
			} else if t, ok := tsAt(s.md, 1); ok {
				ts = t
			}
		}
		idx := jv.NumStr(s.idx)
		if hasU {
			e := event.Event{Harness: ID, SessionID: cid, Ts: ts, Key: ID + ":" + cid + ":step:" + idx, Type: "usage",
				Tokens: &event.Tokens{In: u.int(2), Out: u.int(3), CacheRead: u.int(5), CacheWrite: u.int(4)}}
			if model != "" {
				e.Model, e.Provider = model, "google"
			}
			events = append(events, e)
		} else if model != "" {
			events = append(events, event.Event{Harness: ID, SessionID: cid, Ts: ts, Key: ID + ":" + cid + ":model:" + idx, Type: "model", Model: model})
		}
	}
	cur.N += float64(len(resp))
	cur.Step = lastDone
	if cur.Parent != "" && cur.Parent != cid {
		ts := dbMtime
		if len(events) > 0 {
			ts = events[0].Ts
		}
		events = append(events, event.Event{Harness: ID, SessionID: cid, Ts: ts, Key: ID + ":" + cid + ":meta", Type: "session", ParentSessionID: cur.Parent, InferredParent: true})
	}
	return events, cur, nil
}
