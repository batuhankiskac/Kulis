// Package omp ports src/adapters/omp.js: the omp (oh-my-pi) adapter (pure parser) with its liveness pending-start
// detection and the optional read-only agent.db source (model_usage only).
//
// Source layout (read-only):
//
//	~/.omp/agent/sessions/<cwd-slug>/<ISOts>_<id>.jsonl    main transcripts
//	~/.omp/agent/sessions/<cwd-slug>/<ISOts>_<id>/**.jsonl  nested files: best-effort subagent links
//	~/.omp/agent/agent.db                                  optional sqlite (WAL); usage tables ONLY
//
// Token sources are disjoint (assistant messages vs model_usage records), so nothing double counts. Parent links
// are always inferred. agent.db events use the pseudo-session '@omp-db'.
package omp

import (
	"database/sql"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/perf"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "omp"

var knownTypes = map[string]bool{
	"session": true, "model_change": true, "thinking_level_change": true, "message": true, "model_usage": true, "title": true,
	"title_change": true, "custom": true, "custom_message": true, "change": true, "compaction": true, "branch_summary": true, "label": true, "mode_change": true,
}

var argKeys = []string{"command", "path", "file_path", "pattern", "query", "url", "description", "prompt", "task"}

const (
	startMatchBeforeMs = 1000
	startMatchAfterMs  = 5000
	pendingMax         = 64
	callNamesMax       = 256
)

var (
	nameTsRe   = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_`)
	readyRe    = regexp.MustCompile(`^(\d{1,10})\.ready$`)
	threeDigit = regexp.MustCompile(`^\d{3}$`)
)

func homeOf(env adapters.Env) string { return env.Home }

func sessionsDir(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".omp", "agent", "sessions")
}

func debugDir(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".omp", "debug")
}

func dbPath(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".omp", "agent", "agent.db")
}

// nameTs is the creation time encoded in a session file name, ok=false when absent.
func nameTs(name string) (float64, bool) {
	m := nameTsRe.FindStringSubmatch(name)
	if m == nil {
		return 0, false
	}
	t := safe.ParseDate(m[1] + "T" + m[2] + ":" + m[3] + ":" + m[4] + "." + m[5] + "Z")
	if math.IsNaN(t) {
		return 0, false
	}
	return t, true
}

// startCwd decodes the cwd of a just-started omp process from the one session folder created at its start.
func startCwd(root string, startedAt float64, home string) (out string) {
	defer func() {
		if recover() != nil {
			out = ""
		}
	}()
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	var hits []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		born := safe.BirthtimeMs(filepath.Join(root, e.Name()))
		if born >= startedAt-startMatchBeforeMs && born <= startedAt+startMatchAfterMs {
			hits = append(hits, e.Name())
		}
		if len(hits) > 1 {
			return ""
		}
	}
	if len(hits) != 1 {
		return ""
	}
	slug := hits[0]
	outside := jsx.Len(slug) > 4 && strings.HasPrefix(slug, "--") && strings.HasSuffix(slug, "--")
	p := ""
	if outside {
		p = "/" + strings.ReplaceAll(slug[2:len(slug)-2], "-", "/")
	} else if home != "" && strings.HasPrefix(slug, "-") {
		p = filepath.Join(home, strings.ReplaceAll(slug, "-", "/"))
	}
	if p != "" && safe.DirExists(p) {
		return p
	}
	return ""
}

// splitModel: "provider/model" -> (provider, model); plain ids keep the given provider.
func splitModel(s, provider string) (model, prov string) {
	if s == "" {
		return "", provider
	}
	if provider != "" {
		return s, provider
	}
	if i := strings.Index(s, "/"); i > 0 {
		return s[i+1:], s[:i]
	}
	return s, ""
}

func tokensOf(u jv.Map) *event.Tokens {
	return &event.Tokens{
		In:         safe.CountRaw(u.Get("input")),
		Out:        safe.CountRaw(u.Get("output")),
		CacheRead:  safe.CountRaw(u.Get("cacheRead")),
		CacheWrite: safe.CountRaw(u.Get("cacheWrite")),
	}
}

// finiteMs: a finite non-negative number.
func finiteMs(r jv.Raw) (float64, bool) {
	f, ok := r.Finite()
	if !ok || f < 0 {
		return 0, false
	}
	return f, true
}

// perfInput is what perfOf reads from a call record.
type perfInput struct {
	duration, ttft jv.Raw
	errorStatus    jv.Raw
	errorMessage   jv.Raw
	usage          jv.Raw
}

// applyPerf sets the optional timing/error fields of one call record (only those really present).
func applyPerf(e *event.Event, in perfInput) {
	dur, okD := finiteMs(in.duration)
	ttft, okT := finiteMs(in.ttft)
	if okD {
		e.DurationMs = event.F(dur)
	}
	if okT {
		e.TtftMs = event.F(ttft)
	}
	if okD && okT {
		e.SpeedBasis = "measured"
	}
	if in.usage.IsObjLike() {
		if rt, ok := in.usage.Get("reasoningTokens").Finite(); ok && rt >= 0 {
			n := safe.SafeCount(rt)
			e.ReasoningTokens = &n
		}
	}
	var status *int
	// event.ErrorStatus is an int: integers beyond ±2^53 (which JS would keep
	// as a float like 1e21) are dropped instead of wrapping around.
	if n, ok := in.errorStatus.IsInteger(); ok && n >= -9007199254740991 && n <= 9007199254740991 {
		v := int(n)
		status = &v
	} else if s, ok := in.errorStatus.Str(); ok && threeDigit.MatchString(s) {
		v, _ := strconv.Atoi(s)
		status = &v
	}
	if status != nil {
		e.ErrorStatus = status
	}
	if s, ok := in.errorMessage.Str(); ok {
		if t := perf.SanitizeError(s, status); t != "" {
			e.ErrorText = t
		}
	}
}

func costOf(u jv.Raw) *float64 {
	c := u.Get("cost")
	if c.Kind() == jv.Num {
		return safe.CostRaw(c)
	}
	if c.IsObjLike() {
		return safe.CostRaw(c.Get("total"))
	}
	return nil
}

func argSummary(args jv.Raw) string {
	a := args
	if s, ok := args.Str(); ok {
		if !jsonValid([]byte(s)) {
			return safe.Clip(s, 100)
		}
		a = jv.Of([]byte(s))
	}
	if !a.IsObjLike() {
		return ""
	}
	o := a.Obj()
	for _, k := range argKeys {
		if s, ok := o.Get(k).Str(); ok && s != "" {
			return safe.Clip(s, 100)
		}
	}
	return ""
}

type adapter struct{}

// New returns the omp adapter.
func New() adapters.Adapter { return adapter{} }

// Interface checks for the optional parts.
var (
	_ adapters.PendingStarter = adapter{}
	_ adapters.SQLite         = adapter{}
)

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "omp" }
func (adapter) Color() string      { return "#8b7cf6" }
func (adapter) Confidence() string { return "verified" }

func (adapter) Roots(env adapters.Env) []string {
	if p := sessionsDir(env); p != "" {
		return []string{p}
	}
	return []string{}
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	p := sessionsDir(env)
	if p == "" || !safe.DirExists(p) {
		return adapters.Detect{State: "absent", Reason: "no ~/.omp/agent/sessions directory"}
	}
	return adapters.Detect{State: "ok", Reason: "sessions directory present"}
}

func idOfName(n string) string {
	b := strings.TrimSuffix(n, ".jsonl")
	if i := strings.Index(b, "_"); i >= 0 {
		return b[i+1:]
	}
	return b
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) (out []adapters.SourceRef) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	root := sessionsDir(env)
	if root == "" || !safe.DirExists(root) {
		return nil
	}
	files := safe.WalkFiles(root, safe.WalkOpts{
		MaxDepth:   opts.MaxDepth,
		MaxFiles:   opts.MaxFiles,
		MinMtimeMs: safe.CutoffMs(kit.SinceOf(opts), kit.NowOf(env)),
		Accept: func(rel []string, name string) bool {
			return strings.HasSuffix(name, ".jsonl") && name != "changes.jsonl" && len(rel) >= 2
		},
	})
	out = make([]adapters.SourceRef, 0, len(files))
	for _, f := range files {
		ref := adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: "jsonl", SessionHint: idOfName(f.Rel[len(f.Rel)-1])}
		if len(f.Rel) >= 3 {
			ref.ParentHint = idOfName(f.Rel[1])
			ref.SessionHint = ref.ParentHint + ":" + strings.TrimSuffix(strings.Join(f.Rel[2:], "/"), ".jsonl")
		}
		out = append(out, ref)
	}
	return out
}

type ready struct {
	pid       int
	startedAt float64
}

type walked struct {
	safe.WalkedFile
	born    float64
	hasBorn bool
}

// PendingStarts lists omp processes that run but have no session file yet (see the JS notes).
func (adapter) PendingStarts(env adapters.Env, readJSON adapters.ReadJSON) (out []adapters.PendingStart) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	d := debugDir(env)
	if d == "" || !safe.DirExists(d) || readJSON == nil {
		return nil
	}
	entries, err := os.ReadDir(d)
	if err != nil {
		return nil
	}
	var rs []ready
	for _, e := range entries {
		m := readyRe.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		j := jv.Of(readJSON(filepath.Join(d, e.Name())))
		pid, _ := strconv.Atoi(m[1])
		if !j.IsObjLike() {
			continue
		}
		startedAt := j.Get("startedAt").ToNumber()
		if pid <= 0 || j.Get("pid").ToNumber() != float64(pid) || math.IsNaN(startedAt) || math.IsInf(startedAt, 0) || startedAt <= 0 {
			continue
		}
		rs = append(rs, ready{pid: pid, startedAt: math.Floor(startedAt)})
		if len(rs) >= pendingMax {
			break
		}
	}
	if len(rs) == 0 {
		return nil
	}
	sort.SliceStable(rs, func(i, j int) bool {
		if rs[i].startedAt != rs[j].startedAt {
			return rs[i].startedAt < rs[j].startedAt
		}
		return rs[i].pid < rs[j].pid
	})
	root := sessionsDir(env)
	var files []walked
	if root != "" && safe.DirExists(root) {
		for _, f := range safe.WalkFiles(root, safe.WalkOpts{MaxDepth: 2, MaxFiles: 2000, MinMtimeMs: rs[0].startedAt - startMatchBeforeMs,
			Accept: func(rel []string, name string) bool { return len(rel) == 2 && strings.HasSuffix(name, ".jsonl") }}) {
			b, ok := nameTs(f.Rel[1])
			files = append(files, walked{f, b, ok})
		}
	}
	claimed := map[string]bool{}
	var unresolved []ready
	for _, r := range rs {
		best := -1
		for i, f := range files {
			if claimed[f.Path] || !f.hasBorn {
				continue
			}
			if f.born < r.startedAt-startMatchBeforeMs || f.born > r.startedAt+startMatchAfterMs {
				continue
			}
			if best < 0 || math.Abs(f.born-r.startedAt) < math.Abs(files[best].born-r.startedAt) {
				best = i
			}
		}
		if best >= 0 {
			claimed[files[best].Path] = true
		} else {
			unresolved = append(unresolved, r)
		}
	}
	for _, r := range unresolved {
		found := false
		for _, f := range files {
			if !claimed[f.Path] && f.hasBorn && f.born < r.startedAt-startMatchBeforeMs && f.MtimeMs >= r.startedAt {
				claimed[f.Path] = true
				found = true
				break
			}
		}
		if found {
			continue
		}
		item := adapters.PendingStart{Harness: ID, Pid: r.pid, StartedAt: r.startedAt}
		if root != "" {
			item.Cwd = startCwd(root, r.startedAt, homeOf(env))
		}
		out = append(out, item)
	}
	return out
}

type state struct {
	sid       string
	hasLastTs bool
	lastTs    float64
	firstTs   float64 // 0 = unset
	cwd       string
	callNames *kit.NameMap
}

func stateOf(ctx *adapters.ParseCtx) (*adapters.FileState, *state) {
	fs := ctx.FileState
	if fs == nil {
		fs = &adapters.FileState{}
	}
	st, ok := fs.X.(*state)
	if !ok {
		st = &state{}
		fs.X = st
	}
	return fs, st
}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	if ctx == nil {
		ctx = &adapters.ParseCtx{}
	}
	fs, st := stateOf(ctx)
	defer func() {
		if recover() != nil {
			fs.Unknown++
		}
	}()
	fb := ctx.MtimeMs
	if fb == 0 {
		fb = ctx.Now
	}
	if fb == 0 {
		fb = jsx.NowMs()
	}
	for _, rec := range records {
		events = parseRecord(events, ref, fs, st, rec, fb)
	}
	return events
}

func parseRecord(events []event.Event, ref adapters.SourceRef, fs *adapters.FileState, st *state, rec adapters.Record, fb float64) []event.Event {
	o := jv.Of(rec.Raw).Obj()
	if !o.OK() {
		fs.Unknown++
		return events
	}
	typ, ok := o.Get("type").Str()
	if !ok || !knownTypes[typ] {
		fs.Unknown++
		return events
	}
	if typ == "session" && st.sid == "" {
		if s, ok := o.Get("id").Str(); ok {
			st.sid = s
		}
	}
	sid := ref.SessionHint
	if sid == "" {
		sid = st.sid
	}
	if sid == "" {
		fs.Unknown++
		return events
	}
	mr := o.Get("message")
	var m jv.Map
	if mr.IsObjLike() {
		m = mr.Obj()
	} else {
		mr = nil
	}
	ts, ok := safe.ToMs(o.Get("timestamp"))
	if !ok {
		ts, ok = safe.ToMs(m.Get("timestamp"))
	}
	if !ok {
		ts, ok = safe.ToMs(o.Get("updatedAt"))
	}
	if !ok {
		if st.hasLastTs {
			ts = st.lastTs
		} else {
			ts = fb
		}
	}
	st.lastTs, st.hasLastTs = ts, true
	base := event.Event{Harness: ID, SessionID: sid, Ts: ts}
	explicit := ""
	if s, ok := o.Get("parentSession").Str(); ok {
		explicit = s
	} else if s, ok := o.Get("parentSessionId").Str(); ok {
		explicit = s
	}
	if explicit != "" && explicit != sid {
		base.ParentSessionID = explicit
		base.InferredParent = true
	} else if ref.ParentHint != "" {
		base.ParentSessionID = ref.ParentHint
		base.InferredParent = true
	}
	idk := o.Get("id").S()
	if idk == "" {
		idk = "o" + jv.NumStr(float64(rec.Offset))
	}
	pre := ID + ":" + sid + ":"
	ev := func(key, typ string) event.Event {
		e := base
		e.Key = key
		e.Type = typ
		return e
	}

	switch typ {
	case "session":
		if st.firstTs == 0 {
			st.firstTs = ts
		}
		cwdRaw := o.Get("cwd")
		if s, ok := cwdRaw.Str(); ok && s != "" {
			st.cwd = s
		}
		e := ev(pre+"session", "session")
		e.Ts = st.firstTs
		e.Cwd = cwdRaw.S()
		events = append(events, e)
	case "model_change":
		model, provider := splitModel(o.Get("model").S(), o.Get("provider").S())
		if model != "" {
			e := ev(pre+"model:"+idk, "model")
			e.Model = model
			e.Provider = provider
			events = append(events, e)
		}
	case "title", "title_change":
		if s, ok := o.Get("title").Str(); ok && s != "" {
			e := ev(pre+"title", "title")
			e.Title = safe.Clip(s, 120)
			events = append(events, e)
		}
	case "model_usage":
		u := o.Get("usage")
		if !u.IsObjLike() {
			fs.Unknown++
			break
		}
		e := ev(pre+"usage:"+idk, "usage")
		e.Model = o.Get("model").S()
		e.Provider = o.Get("provider").S()
		e.Tokens = tokensOf(u.Obj())
		e.ReportedCost = costOf(u)
		if s, ok := o.Get("stopReason").Str(); ok {
			e.StopReason = s
		}
		applyPerf(&e, perfInput{duration: o.Get("duration"), ttft: o.Get("ttft"), errorStatus: o.Get("errorStatus"), errorMessage: o.Get("errorMessage"), usage: u})
		events = append(events, e)
	case "message":
		role, ok := m.Get("role").Str()
		if mr == nil || !ok {
			fs.Unknown++
			break
		}
		switch role {
		case "assistant":
			events = parseAssistant(events, st, m, ev, pre, idk)
		case "user":
			c := m.Get("content")
			raw := ""
			if s, ok := c.Str(); ok {
				raw = s
			} else if c.IsArr() {
				var parts []string
				c.Each(func(_ int, b jv.Raw) bool {
					if b.Get("type").S() == "text" {
						t := b.Get("text")
						if t.Nullish() {
							parts = append(parts, "")
						} else {
							parts = append(parts, t.JSString())
						}
					}
					return true
				})
				raw = strings.Join(parts, " ")
			}
			if text := safe.Clip(raw, 160); text != "" {
				e := ev(pre+"user:"+idk, "message")
				e.Role = "user"
				e.Text = text
				events = append(events, e)
			}
		case "toolResult":
			cid := m.Get("toolCallId").S()
			isErr := m.Get("isError").True()
			e := ev(pre+"res:"+idk, "progress")
			e.CallID = cid
			events = append(events, e)
			e = ev(pre+"tres:"+idk, "tool_result")
			e.CallID = cid
			e.OK = event.B(!isErr)
			events = append(events, e)
			if isErr {
				tn := m.Get("toolName").S()
				if tn == "" && m.Get("toolCallId").IsStr() {
					tn = st.callNames.Get(m.Get("toolCallId").S())
				}
				c := m.Get("content")
				et := ""
				if s, ok := c.Str(); ok {
					et = s
				} else if c.IsArr() {
					var parts []string
					c.Each(func(_ int, x jv.Raw) bool {
						parts = append(parts, x.Get("text").S())
						return true
					})
					et = strings.Join(parts, " ")
				}
				e = ev(pre+"err:"+idk, "tool_error")
				e.CallID = cid
				e.Sig = kit.ErrorSig(tn, et)
				events = append(events, e)
			}
		}
	case "custom":
		switch o.Get("customType").S() {
		case "tool_execution_start":
			e := ev(pre+"start:"+idk, "progress")
			e.ToolStarted = true
			if d := o.Get("data"); d.Truthy() {
				e.CallID = d.Get("toolCallId").S()
			}
			events = append(events, e)
		case "session_exit":
			events = append(events, ev(pre+"exit:"+idk, "exit"))
		case "session_activation":
			events = append(events, ev(pre+"act:"+idk, "progress"))
		}
	}
	return events
}

func parseAssistant(events []event.Event, st *state, m jv.Map, ev func(string, string) event.Event, pre, idk string) []event.Event {
	ur := m.Get("usage")
	hasUsage := ur.IsObjLike()
	if hasUsage || m.Get("stopReason").S() == "error" {
		e := ev(pre+"msg:"+idk, "usage")
		e.Model = m.Get("model").S()
		e.Provider = m.Get("provider").S()
		if hasUsage {
			e.Tokens = tokensOf(ur.Obj())
			e.ReportedCost = costOf(ur)
		} else {
			e.Tokens = &event.Tokens{}
			ur = jv.Raw("{}")
		}
		if s, ok := m.Get("stopReason").Str(); ok {
			e.StopReason = s
		}
		applyPerf(&e, perfInput{duration: m.Get("duration"), ttft: m.Get("ttft"), errorStatus: m.Get("errorStatus"), errorMessage: m.Get("errorMessage"), usage: ur})
		events = append(events, e)
	}
	c := m.Get("content")
	var sb strings.Builder
	handle := func(bi int, b jv.Raw) {
		if !b.IsObjLike() {
			return
		}
		bo := b.Obj()
		bt := bo.Get("type").S()
		name, isName := bo.Get("name").Str()
		if (bt == "toolCall" || bt == "tool_use" || bt == "tool_call") && isName {
			idRaw := bo.Get("id")
			tid := idk + ":" + jv.NumStr(float64(bi)) + ":" + name
			if idRaw.Truthy() {
				tid = idRaw.JSString()
			}
			id := idRaw.S()
			targs := bo.Get("arguments")
			if targs.Nullish() {
				targs = bo.Get("input")
			}
			files := kit.FilesFromToolInput(name, targs, st.cwd)
			if id != "" {
				if st.callNames == nil {
					st.callNames = kit.NewNameMap(callNamesMax)
				}
				st.callNames.Set(id, name)
			}
			e := ev(pre+"tool:"+tid, "tool")
			e.CallID = id
			t := &event.Tool{Name: name, Summary: argSummary(targs), Sig: kit.ToolSig(name, targs)}
			if len(files) > 0 {
				t.Files = files
			}
			e.Tool = t
			events = append(events, e)
			if targs.IsObjLike() {
				if cmd, ok := targs.Get("command").Str(); ok {
					for i, h := range safe.SpawnedHarnesses(cmd) {
						se := ev(pre+"spawn:"+tid+":"+jv.NumStr(float64(i)), "spawn")
						se.Spawn = &event.Spawn{Harness: h}
						events = append(events, se)
					}
				}
			}
		} else if bt == "text" {
			if s, ok := bo.Get("text").Str(); ok {
				sb.WriteString(" ")
				sb.WriteString(s)
			}
		}
	}
	if c.IsArr() {
		c.Each(func(i int, b jv.Raw) bool { handle(i, b); return true })
	} else if s, ok := c.Str(); ok {
		sb.WriteString(" ")
		sb.WriteString(s)
	}
	if text := safe.Clip(sb.String(), 160); text != "" {
		e := ev(pre+"text:"+idk, "message")
		e.Role = "assistant"
		e.Text = text
		events = append(events, e)
	}
	return events
}

// ---------------------------------------------------------------- agent.db (read-only, model_usage only)

// SQLitePaths lists the one database (the core opens it read-only and owns the handle).
func (adapter) SQLitePaths(env adapters.Env, _ float64) []string {
	if p := dbPath(env); p != "" {
		return []string{p}
	}
	return nil
}

// cursorRowid reads {rowid} from a cursor (map from JSON or this package's own value).
func cursorRowid(c any) float64 {
	switch x := c.(type) {
	case map[string]any:
		return anyNum(x["rowid"])
	case map[string]float64:
		return x["rowid"]
	}
	return 0
}

func anyNum(v any) float64 {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case int64:
		f = float64(x)
	case int:
		f = float64(x)
	case string:
		f = jv.StrToNumber(x)
	default:
		return 0
	}
	if math.IsNaN(f) {
		return 0
	}
	return f
}

// anyStr is String(v) for a database value; ok=false for null.
func anyStr(v any) (string, bool) {
	switch x := v.(type) {
	case nil:
		return "", false
	case string:
		return x, true
	case int64:
		return strconv.FormatInt(x, 10), true
	case float64:
		return jv.NumStr(x), true
	case []byte:
		return string(x), true
	}
	return "", false
}

func anyRaw(v any) jv.Raw {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil
		}
		return jv.Raw(strconv.FormatFloat(x, 'g', -1, 64))
	case int64:
		return jv.Raw(strconv.FormatInt(x, 10))
	}
	return nil
}

// SQLiteRead reads one bounded batch of model_usage after the cursor. Busy/locked errors are returned so the
// registry retries; any other failure (missing table, denied, corrupt) leaves the adapter JSONL-only.
func (adapter) SQLiteRead(db *sql.DB, cursor any, _ string, _ int) (events []event.Event, next any, err error) {
	rowid := cursorRowid(cursor)
	defer func() {
		next = map[string]any{"rowid": rowid}
		if r := recover(); r != nil {
			err = nil
		}
		if err != nil && !safe.IsBusyError(err) {
			err = nil
		}
	}()
	const table = "model_usage"
	if err = safe.GuardTable(table, ""); err != nil {
		return events, nil, err
	}
	cols, err := safe.SafeColumns(db, table, "")
	if err != nil {
		return events, nil, err
	}
	have := map[string]bool{}
	for _, c := range cols {
		have[c] = true
	}
	perCall := have["input_tokens"] || have["output_tokens"]
	wanted := []string{"model_key", "last_used_at", "provider", "model"}
	if perCall {
		wanted = []string{"model", "provider", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost", "timestamp", "created_at", "duration", "ttft"}
	}
	var sel []string
	for _, c := range wanted {
		if have[c] {
			sel = append(sel, c)
		}
	}
	if len(sel) == 0 {
		return events, nil, nil
	}
	rows, err := safe.SafeSelect(db, table, sel, safe.SelectOpts{AfterRowid: rowid, Limit: 1000})
	if err != nil {
		return events, nil, err
	}
	for _, r := range rows {
		rowid = math.Max(rowid, anyNum(r["_rowid"]))
		mv := r["model"]
		if mv == nil {
			mv = r["model_key"]
		}
		ms, _ := mv.(string)
		pv, _ := r["provider"].(string)
		model, provider := splitModel(ms, pv)
		if model == "" {
			continue
		}
		rid, _ := anyStr(r["_rowid"])
		if perCall {
			stamp, ok := anyStr(r["timestamp"])
			if !ok {
				stamp, _ = anyStr(r["created_at"])
			}
			ts, ok := safe.ToMs(dbVal(r["timestamp"]))
			if !ok {
				ts, ok = safe.ToMs(dbVal(r["created_at"]))
			}
			if !ok {
				ts = jsx.NowMs()
			}
			e := event.Event{Key: ID + ":db:usage:" + rid + ":" + stamp, Harness: ID, SessionID: "@omp-db", Ts: ts, Type: "usage", Model: model, Provider: provider}
			e.Tokens = &event.Tokens{In: safe.CountAny(r["input_tokens"]), Out: safe.CountAny(r["output_tokens"]), CacheRead: safe.CountAny(r["cache_read_tokens"]), CacheWrite: safe.CountAny(r["cache_write_tokens"])}
			e.ReportedCost = safe.CostAny(r["cost"])
			applyPerf(&e, perfInput{duration: anyRaw(r["duration"]), ttft: anyRaw(r["ttft"])})
			events = append(events, e)
			continue
		}
		key, ok := anyStr(r["model_key"])
		if !ok {
			key = model
		}
		ts, ok := safe.ToMs(dbVal(r["last_used_at"]))
		if !ok {
			ts = jsx.NowMs()
		}
		events = append(events, event.Event{Key: ID + ":db:model:" + key, Harness: ID, SessionID: "@omp-db", Ts: ts, Type: "model", Model: model, Provider: provider})
	}
	return events, nil, nil
}

// dbVal maps a database value to what safe.ToMs accepts (blobs are not timestamps).
func dbVal(v any) any {
	switch x := v.(type) {
	case string, float64, int64:
		return x
	}
	return nil
}
