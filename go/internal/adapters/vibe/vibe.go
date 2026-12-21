// Package vibe ports src/adapters/vibe.js: the Mistral Vibe adapter (pure parser).
//
// Source (read-only): ~/.vibe/logs/session/
//
//	<prefix>_<date>_<time>_<short id>/{messages.jsonl, meta.json}   older per-session layout (from docs)
//	unified/<session id>/{listing-summary.json, meta.json, journal/<seq>.jsonl}   Vibe 3.x (verified)
//
// messages.jsonl has no timestamps and no usage: line times fall back to the file mtime. The unified tokenUsage
// is cumulative per session (one key, vibe:<id>:usage, from both the summary and the journal) and inputTokens
// includes cachedInputTokens. Everything else in a unified session directory is internal state and never read.
// Session id = the 8-char short id at the end of an old-layout directory name (Vibe's shorten_session_id).
package vibe

import (
	"encoding/json"
	"math"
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
const ID = "vibe"

const unified = "unified"

var (
	notSessions = map[string]bool{"plugins": true, "continue-pointers": true}
	unifiedJSON = map[string]bool{"listing-summary.json": true, "meta.json": true}
	shortRe     = regexp.MustCompile(`(?i)_([0-9a-f]{8})$`)
	extRe       = regexp.MustCompile(`\.jsonl?$`)
)

func sessionDir(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".vibe", "logs", "session")
}

// isUnifiedFile: unified/<id>/{listing-summary.json, meta.json} and unified/<id>/journal/<seq>.jsonl only.
func isUnifiedFile(rel []string) bool {
	if len(rel) == 3 {
		return unifiedJSON[rel[2]]
	}
	return len(rel) == 4 && rel[2] == "journal" && strings.HasSuffix(rel[3], ".jsonl")
}

// baseName is path.basename for a POSIX path.
func baseName(p string) string {
	p = strings.TrimRight(p, "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		p = p[i+1:]
	}
	return p
}

// toolName: Vibe tool ids are namespaced ('file_system.bash'): the last part is the tool.
func toolName(t string) string {
	if i := strings.LastIndex(t, "."); i >= 0 && i+1 < len(t) {
		return t[i+1:]
	}
	return t
}

func textOf(c jv.Raw) string {
	if s, ok := c.Str(); ok {
		return s
	}
	out := ""
	c.Each(func(_ int, x jv.Raw) bool {
		if s, ok := x.Get("text").Str(); ok && s != "" {
			out = s
			return false
		}
		return true
	})
	return out
}

// firstTruthy is a || b || c over raw JSON values (nil when none is truthy).
func firstTruthy(o jv.Raw, keys ...string) jv.Raw {
	for _, k := range keys {
		if v := o.Get(k); v.Truthy() {
			return v
		}
	}
	return nil
}

// nullish is a ?? b ?? c over raw JSON values.
func nullish(vs ...jv.Raw) jv.Raw {
	for _, v := range vs {
		if !v.Nullish() {
			return v
		}
	}
	return nil
}

type adapter struct{}

// New returns the vibe adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "Mistral Vibe" }
func (adapter) Color() string      { return "#fa520f" }
func (adapter) Confidence() string { return "verified" }

func (adapter) Roots(env adapters.Env) []string {
	if p := sessionDir(env); p != "" {
		return []string{p}
	}
	return []string{}
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	p := sessionDir(env)
	if p == "" || !safe.DirExists(p) {
		return adapters.Detect{State: "absent", Reason: "no ~/.vibe/logs/session directory"}
	}
	if safe.DirExists(filepath.Join(p, unified)) {
		return adapters.Detect{State: "ok", Reason: "unified session store present (verified against real sessions)"}
	}
	return adapters.Detect{State: "ok", Reason: "session log directory present (older per-session layout, from source) [from docs]"}
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) (out []adapters.SourceRef) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	root := sessionDir(env)
	if root == "" || !safe.DirExists(root) {
		return nil
	}
	maxDepth := opts.MaxDepth
	if maxDepth == 0 {
		maxDepth = 6
	}
	maxFiles := opts.MaxFiles
	if maxFiles == 0 {
		maxFiles = 20000
	}
	files := safe.WalkFiles(root, safe.WalkOpts{
		MaxDepth:   maxDepth,
		MaxFiles:   maxFiles,
		MinMtimeMs: safe.CutoffMs(kit.SinceOf(opts), kit.NowOf(env)),
		Accept: func(rel []string, name string) bool {
			for _, r := range rel {
				if r == "active" {
					return false
				}
			}
			if strings.HasPrefix(name, ".") || strings.HasSuffix(name, ".lock.json") || strings.HasSuffix(name, ".lock") {
				return false
			}
			if rel[0] == unified {
				return isUnifiedFile(rel)
			}
			if notSessions[rel[0]] {
				return false // Vibe's own plugin store / resume pointers, not sessions
			}
			return strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".jsonl")
		},
	})
	out = make([]adapters.SourceRef, 0, len(files))
	for _, f := range files {
		if f.Rel[0] == unified {
			kind := "json"
			if strings.HasSuffix(f.Rel[len(f.Rel)-1], ".jsonl") {
				kind = "jsonl"
			}
			out = append(out, adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: kind, SessionHint: f.Rel[1], Extra: map[string]string{"layout": unified}})
			continue
		}
		b := extRe.ReplaceAllString(filepath.Base(f.Path), "")
		dir := b
		if len(f.Rel) >= 2 {
			dir = f.Rel[len(f.Rel)-2]
		}
		hint := dir
		if m := shortRe.FindStringSubmatch(dir); m != nil {
			hint = m[1]
		}
		// meta.json is a small whole document (kind json); any other .json stays mtime-only.
		kind := "mtime"
		if strings.HasSuffix(f.Path, ".jsonl") {
			kind = "jsonl"
		} else if filepath.Base(f.Path) == "meta.json" {
			kind = "json"
		}
		out = append(out, adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: kind, SessionHint: hint})
	}
	return out
}

type state struct {
	model          string
	hasLastTs      bool
	lastTs         float64
	sessionEmitted bool
	cwd            string
	firstTs        float64 // 0 = unset (JS !st.firstTs)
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

func stampOf(ctx *adapters.ParseCtx) float64 {
	if ctx.MtimeMs != 0 {
		return ctx.MtimeMs
	}
	if ctx.Now != 0 {
		return ctx.Now
	}
	return jsx.NowMs()
}

func isUnifiedRef(ref adapters.SourceRef) bool {
	if ref.Extra != nil && ref.Extra["layout"] == unified {
		return true
	}
	if ref.Path == "" {
		return false
	}
	for _, p := range strings.FieldsFunc(ref.Path, func(r rune) bool { return r == '/' || r == '\\' }) {
		if p == unified {
			return true
		}
	}
	return false
}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	if ctx == nil {
		ctx = &adapters.ParseCtx{}
	}
	fs, st := stateOf(ctx)
	stamp := stampOf(ctx)
	hint := ref.SessionHint
	if hint == "" {
		if ref.Path != "" {
			hint = extRe.ReplaceAllString(baseName(ref.Path), "")
		} else {
			hint = "unknown"
		}
	}
	p := &parser{ref: ref, fs: fs, st: st, stamp: stamp, hint: hint, unified: isUnifiedRef(ref)}
	func() {
		defer func() {
			if recover() != nil {
				fs.Unknown++
			}
		}()
		for _, rec := range records {
			p.record(rec)
		}
	}()
	if fs.Recognized == 0 || ref.Kind == "mtime" {
		p.events = append(p.events, event.Event{Harness: ID, SessionID: hint, Ts: stamp, Key: ID + ":" + hint + ":mtime", Type: "session"})
	}
	return p.events
}

type parser struct {
	ref         adapters.SourceRef
	fs          *adapters.FileState
	st          *state
	stamp       float64
	hint        string
	unified     bool
	realInBatch bool
	events      []event.Event
}

func (p *parser) ev(ts float64, key, typ string) event.Event {
	return event.Event{Harness: ID, SessionID: p.hint, Ts: ts, Key: ID + ":" + p.hint + ":" + key, Type: typ}
}

func (p *parser) toMsOr(r jv.Raw, fb float64) float64 {
	if t, ok := safe.ToMs(r); ok {
		return t
	}
	return fb
}

func (p *parser) record(rec adapters.Record) {
	r := jv.Of(rec.Raw)
	if !r.IsObj() {
		p.fs.Unknown++
		return
	}
	if p.unified {
		n := len(p.events)
		p.unifiedEvents(r.Obj())
		if len(p.events) > n {
			p.fs.Recognized++
		} else if p.ref.Kind == "json" {
			p.fs.Unknown++
		}
		return
	}
	o := r.Obj()
	if p.ref.Kind == "json" {
		p.metaJSON(o)
		return
	}
	p.message(o, rec)
}

// metaJSON is the meta.json of an old-layout session directory.
func (p *parser) metaJSON(o jv.Map) {
	sidRaw := o.Get("session_id").S()
	if sidRaw == "" {
		p.fs.Unknown++
		return
	}
	p.fs.Recognized++
	var env, cfg jv.Raw
	if e := o.Get("environment"); e.IsObjLike() {
		env = e
	}
	if c := o.Get("config"); c.IsObjLike() {
		cfg = c
	}
	par := ""
	if s := o.Get("parent_session_id").S(); s != "" {
		par = jsx.Head(s, 8)
	}
	t0 := p.toMsOr(o.Get("start_time"), p.stamp)
	model := cfg.Get("model_name").S()
	if model == "" {
		model = cfg.Get("active_model").S()
	}
	bts := p.toMsOr(o.Get("end_time"), p.stamp)
	e := p.ev(t0, "meta", "session")
	if par != "" && par != p.hint {
		e.ParentSessionID = par
	}
	e.Cwd = env.Get("working_directory").S()
	if t := o.Get("title").S(); t != "" {
		e.Title = safe.Clip(t, 120)
	}
	p.events = append(p.events, e)
	if model != "" {
		e := p.ev(bts, "model", "model")
		e.Model = model
		e.Provider = "mistral"
		p.events = append(p.events, e)
	}
	var s jv.Raw
	if x := o.Get("stats"); x.IsObjLike() {
		s = x
	}
	// Counts are cleaned before the guard (a string or negative count is no usage) and cached is part of the prompt.
	prompt := safe.CountRaw(s.Get("session_prompt_tokens"))
	completion := safe.CountRaw(s.Get("session_completion_tokens"))
	if prompt != 0 || completion != 0 {
		cached := min(prompt, safe.CountRaw(s.Get("session_cached_tokens")))
		e := p.ev(bts, "usage", "usage")
		e.Model = model
		e.Provider = "mistral"
		e.Tokens = &event.Tokens{In: prompt - cached, Out: completion, CacheRead: cached}
		p.events = append(p.events, e)
	}
}

// usageOf reads an OpenAI/Anthropic-style usage object of a messages.jsonl line (nil when empty).
func usageOf(o jv.Map) *event.Tokens {
	u := o.Get("usage")
	if !u.Truthy() {
		u = o.Get("token_usage")
	}
	if !u.Truthy() {
		u = o.Get("message").Get("usage")
	}
	if !u.IsObjLike() {
		return nil
	}
	rawIn := safe.CountRaw(nullish(u.Get("input_tokens"), u.Get("prompt_tokens"), u.Get("input")))
	out := safe.CountRaw(nullish(u.Get("output_tokens"), u.Get("completion_tokens"), u.Get("output")))
	cachedTok := !u.Get("cache_read_input_tokens").Defined() && !u.Get("cacheRead").Defined() && u.Get("cached_tokens").Defined()
	cr := safe.CountRaw(nullish(u.Get("cache_read_input_tokens"), u.Get("cached_tokens"), u.Get("cacheRead")))
	cw := safe.CountRaw(nullish(u.Get("cache_creation_input_tokens"), u.Get("cacheWrite")))
	// OpenAI-style cached_tokens is a SUBSET of prompt_tokens (the meta.json branch subtracts it too).
	inp := rawIn
	if cachedTok {
		inp = max(0, rawIn-cr)
	}
	if inp == 0 && out == 0 && cr == 0 && cw == 0 {
		return nil
	}
	return &event.Tokens{In: inp, Out: out, CacheRead: cr, CacheWrite: cw}
}

var summaryKeys = []string{"command", "path", "file_path", "pattern", "query"}

// callSummary is the summary of one tool call's arguments (a JSON string or an object).
func callSummary(args jv.Raw) string {
	a := args
	if s, ok := args.Str(); ok {
		if !json.Valid([]byte(s)) {
			return safe.Clip(s, 100)
		}
		a = jv.Of([]byte(s))
	}
	if !a.Truthy() {
		return ""
	}
	return safe.ClipRaw(firstTruthy(a, summaryKeys...), 100)
}

func (p *parser) message(o jv.Map, rec adapters.Record) {
	st := p.st
	role := o.Get("role").S()
	if role == "" {
		role = o.Get("message").Get("role").S()
	}
	usage := usageOf(o)
	calls := o.Get("tool_calls")
	nCalls := calls.Len()
	content := ""
	if s, ok := o.Get("content").Str(); ok {
		content = s
	} else if s, ok := o.Get("message").Get("content").Str(); ok {
		content = s
	}
	if role == "" && usage == nil && nCalls == 0 && o.Get("cwd").S() == "" && o.Get("model").S() == "" {
		p.fs.Unknown++
		return
	}
	p.fs.Recognized++
	// No timestamp: within this batch, inherit a real timestamp seen earlier in it (R40-03); otherwise (and for
	// lines appended in a later scan) the file's mtime, never earlier than the line before (R39-02, R41-01).
	own, ok := safe.ToMs(nullish(o.Get("timestamp"), o.Get("created_at"), o.Get("time")))
	var ts float64
	switch {
	case ok:
		p.realInBatch = true
		ts = own
	case p.realInBatch:
		ts = st.lastTs
	default:
		last := 0.0
		if st.hasLastTs {
			last = st.lastTs
		}
		ts = math.Max(last, p.stamp)
	}
	st.lastTs, st.hasLastTs = ts, true
	idk := o.Get("message_id").S()
	if idk == "" {
		idk = o.Get("id").S()
	}
	if idk == "" {
		idk = "o" + jv.NumStr(float64(rec.Offset))
	}
	cwd := o.Get("cwd").S()
	if cwd == "" {
		cwd = o.Get("working_directory").S()
	}
	if !st.sessionEmitted || (cwd != "" && st.cwd == "") {
		if cwd != "" {
			st.cwd = cwd
		}
		st.sessionEmitted = true
		if st.firstTs == 0 {
			st.firstTs = ts
		}
		e := p.ev(st.firstTs, "session", "session")
		e.Cwd = st.cwd
		p.events = append(p.events, e)
	}
	model := o.Get("model").S()
	if model == "" {
		model = o.Get("message").Get("model").S()
	}
	if usage != nil {
		e := p.ev(ts, "msg:"+idk, "usage")
		e.Model = model
		e.Provider = "mistral"
		e.Tokens = usage
		p.events = append(p.events, e)
	} else if model != "" && model != st.model {
		st.model = model
		e := p.ev(ts, "model:"+idk, "model")
		e.Model = model
		e.Provider = "mistral"
		p.events = append(p.events, e)
	}
	calls.Each(func(ci int, c jv.Raw) bool {
		fn := c.Get("function")
		name := fn.Get("name").S()
		if name == "" {
			name = c.Get("name").S()
		}
		if name == "" {
			return true
		}
		// (c.function && c.function.arguments) ?? c.arguments
		var args jv.Raw
		switch {
		case fn.Truthy():
			args = nullish(fn.Get("arguments"), c.Get("arguments"))
		case fn.Nullish():
			args = c.Get("arguments")
		default:
			args = fn // a falsy primitive: no summary
		}
		key := c.Get("id").S()
		if key == "" {
			key = idk + ":" + jv.NumStr(float64(ci)) + ":" + name
		}
		e := p.ev(ts, "tool:"+key, "tool")
		e.Tool = &event.Tool{Name: name, Summary: callSummary(args)}
		p.events = append(p.events, e)
		return true
	})
	if (role == "assistant" || role == "user") && content != "" {
		e := p.ev(ts, role+":"+idk, "message")
		e.Role = role
		e.Text = safe.Clip(content, 160)
		p.events = append(p.events, e)
	}
}

// ---------------------------------------------------------------- unified layout

func (p *parser) sessionEvents(s jv.Raw, md jv.Raw) {
	st := p.st
	created, hasCreated := safe.ToMs(s.Get("createdAt"))
	updated := p.toMsOr(s.Get("updatedAt"), p.stamp)
	par := s.Get("parentSessionId").S()
	cwd := md.Get("cwd").S()
	if cwd == "" {
		cwd = md.Get("origin_cwd").S()
	}
	title := s.Get("title").S()
	if title == "" {
		title = s.Get("preview").S()
	}
	ts := updated
	if hasCreated {
		ts = created
	}
	e := p.ev(ts, "session", "session")
	if par != "" && par != p.hint {
		e.ParentSessionID = par
	}
	e.Cwd = cwd
	if title != "" {
		e.Title = safe.Clip(title, 120)
	}
	p.events = append(p.events, e)
	model := md.Get("active_model").S()
	if model == "" {
		model = st.model
	}
	if model != "" && model != st.model {
		st.model = model
		e := p.ev(updated, "model", "model")
		e.Model = model
		e.Provider = "mistral"
		p.events = append(p.events, e)
	}
	if u := s.Get("tokenUsage"); u.IsObj() {
		input := safe.CountRaw(u.Get("inputTokens"))
		cached := min(input, safe.CountRaw(u.Get("cachedInputTokens")))
		outTok := safe.CountRaw(u.Get("outputTokens"))
		// An idle session finished its turn: it is waiting for the human (same signal as Claude's end_turn).
		status := s.Get("status")
		idle := status.IsObj() && status.Get("type").S() == "idle"
		if input != 0 || outTok != 0 {
			e := p.ev(updated, "usage", "usage")
			e.Model = st.model
			e.Provider = "mistral"
			e.Tokens = &event.Tokens{In: input - cached, Out: outTok, CacheRead: cached}
			if idle {
				e.StopReason = "end_turn"
			}
			p.events = append(p.events, e)
		}
	}
}

func objOrNil(r jv.Raw) jv.Raw {
	if r.IsObj() {
		return r
	}
	return nil
}

func (p *parser) unifiedEvents(o jv.Map) {
	st := p.st
	name := baseName(p.ref.Path)
	switch name {
	case "listing-summary.json":
		e := objOrNil(o.Get("entry"))
		s := objOrNil(e.Get("session"))
		if s == nil {
			return
		}
		p.sessionEvents(s, objOrNil(e.Get("metadata")))
		return
	case "meta.json":
		if o.Get("session_id").S() == "" {
			return
		}
		cfg := objOrNil(o.Get("config"))
		env := objOrNil(o.Get("environment"))
		model := cfg.Get("model_name").S()
		if model == "" {
			model = cfg.Get("active_model").S()
		}
		t0 := p.toMsOr(o.Get("start_time"), p.stamp)
		par := o.Get("parent_session_id").S()
		e := p.ev(t0, "meta", "session")
		if par != "" && par != p.hint {
			e.ParentSessionID = par
		}
		e.Cwd = env.Get("working_directory").S()
		if t := o.Get("title").S(); t != "" {
			e.Title = safe.Clip(t, 120)
		}
		p.events = append(p.events, e)
		if model != "" {
			st.model = model
			e := p.ev(p.toMsOr(o.Get("end_time"), t0), "model", "model")
			e.Model = model
			e.Provider = "mistral"
			p.events = append(p.events, e)
		}
		return
	}
	// journal line
	if o.Get("type").S() != "projection_delta" {
		return
	}
	pl := objOrNil(o.Get("payload"))
	pl.Get("delta").Each(func(_ int, d jv.Raw) bool {
		if !d.IsObj() {
			return true
		}
		env := objOrNil(d.Get("state"))
		if d.Get("op").S() == "set_envelope" && env != nil && env.Get("session").IsObj() {
			p.sessionEvents(env.Get("session"), nil)
			return true
		}
		e := objOrNil(d.Get("entry"))
		id := e.Get("id").S()
		if e == nil || id == "" {
			return true
		}
		ts := p.toMsOr(e.Get("createdAt"), p.stamp)
		typ := e.Get("type").S()
		title := e.Get("title").S()
		if typ == "effect" && title != "" {
			inp := objOrNil(objOrNil(e.Get("detail")).Get("input"))
			summary := safe.ClipRaw(firstTruthy(inp, "command", "path", "file_path", "pattern", "query", "url"), 100)
			gs := e.Get("generationStatus").S()
			done := gs == "completed" || gs == "failed"
			callID := e.Get("toolCallId").S()
			if callID == "" {
				callID = id
			}
			// The call (same key for its in_progress and completed copies), then its result as a progress event.
			ev := p.ev(ts, "fx:"+id, "tool")
			ev.Tool = &event.Tool{Name: toolName(title), Summary: summary}
			ev.CallID = callID
			p.events = append(p.events, ev)
			if done {
				ev := p.ev(math.Max(ts, p.toMsOr(e.Get("updatedAt"), ts)), "fx:"+id+":done", "progress")
				ev.CallID = callID
				p.events = append(p.events, ev)
			}
		} else if role := e.Get("role").S(); typ == "message" && (role == "assistant" || role == "user") {
			if text := textOf(e.Get("content")); text != "" {
				ev := p.ev(ts, role+":"+id, "message")
				ev.Role = role
				ev.Text = safe.Clip(text, 160)
				p.events = append(p.events, ev)
			}
		}
		return true
	})
}
