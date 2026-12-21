// Package codex ports src/adapters/codex.js: the OpenAI Codex CLI / Codex Desktop adapter (pure parser, tolerant).
//
// Source layout (read-only): ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl. Record shapes are
// {timestamp, ordinal, type, payload}; see the JS file for the full list. No double counting: once a file has a
// token_usage_record, token_count usage is ignored for that file. A file that yields nothing recognisable (or an
// mtime ref) emits an mtime-only session event so the session still shows up.
package codex

import (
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
const ID = "codex"

var knownTypes = map[string]bool{"session_meta": true, "turn_context": true, "event_msg": true, "response_item": true, "compacted": true, "token_usage_record": true, "world_state": true, "inter_agent_communication_metadata": true}

const (
	estMinGapMs  = 300
	estMaxGapMs  = 10 * 60000
	estMinOut    = 20
	callNamesMax = 256
)

var (
	uuidTail       = regexp.MustCompile(`(?i)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)
	agentsMD       = regexp.MustCompile(`^# AGENTS\.md instructions((?: for [^\n]*)?)\r?\n[ \t\r\n]{0,64}<INSTRUCTIONS>`) // {0,1024} checked in isAgentsMD
	filesPreamble  = regexp.MustCompile(`^# Files (?:mentioned|pasted) by the user:[ \t]*\r?\n`)
	myRequest      = regexp.MustCompile(`(?m)^## My request(?: for Codex)?:[ \t]*`)
	imageTag       = regexp.MustCompile(`(?i)</?image\b[^<>]{0,400}>`)
	parentKey      = regexp.MustCompile(`(?i)parent.*(thread|session|id)`)
	planTypeRe     = regexp.MustCompile(`(?i)^[a-z0-9_-]{1,24}$`)
	exitCodeRe     = regexp.MustCompile(`(?i)(?:exited with code|exit code:?)[` + jv.SpaceClass + `]*(\d+)`)
	closingTagOnly = regexp.MustCompile(`^</[A-Za-z][A-Za-z0-9_-]*>$`)
)

// CodexUserText is the text a Codex user message shows as the prompt; ok=false when it is injected.
func CodexUserText(raw string) (string, bool) {
	s := jv.Trim(raw)
	if safe.IsInjectedWrapper(s) || isAgentsMD(s) {
		return "", false
	}
	if filesPreamble.MatchString(s) {
		if loc := myRequest.FindStringIndex(s); loc != nil {
			req := jv.Trim(imageTag.ReplaceAllLiteralString(s[loc[1]:], ""))
			if req != "" && !safe.IsInjectedWrapper(req) {
				return req, true
			}
			return "", false
		}
	}
	return raw, true
}

type state struct {
	hasLastTs  bool
	lastTs     float64
	provider   string
	cwd        string
	parent     string
	firstTs    float64 // 0 = unset (JS !st.firstTs)
	hasModel   bool
	model      string
	hasRecords bool
	hasTotal   bool
	lastTotal  float64
	callNames  *kit.NameMap

	hasIn    bool
	inCount  int
	hasInTs  bool
	inTs     float64
	answered bool
}

type adapter struct{}

// New returns the Codex adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "Codex" }
func (adapter) Color() string      { return "#10a37f" }
func (adapter) Confidence() string { return "verified" }

func sessionsDir(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".codex", "sessions")
}

func (adapter) Roots(env adapters.Env) []string {
	if p := sessionsDir(env); p != "" {
		return []string{p}
	}
	return []string{}
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	p := sessionsDir(env)
	if p == "" || !safe.DirExists(p) {
		return adapters.Detect{State: "absent", Reason: "no ~/.codex/sessions directory"}
	}
	return adapters.Detect{State: "ok", Reason: "sessions directory present (record types verified against real rollouts)"}
}

func basenameExt(p, ext string) string {
	b := filepath.Base(p)
	if b != ext && strings.HasSuffix(b, ext) {
		return b[:len(b)-len(ext)]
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
		Accept:     func(_ []string, name string) bool { return strings.HasSuffix(name, ".jsonl") },
	})
	out = make([]adapters.SourceRef, 0, len(files))
	for _, f := range files {
		b := basenameExt(f.Path, ".jsonl")
		if m := uuidTail.FindStringSubmatch(b); m != nil {
			b = m[1]
		}
		out = append(out, adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: "jsonl", SessionHint: b})
	}
	return out
}

// findParent: the first non-empty string under a key like parent*id inside source.subagent (depth <= 4).
func findParent(x jv.Raw, depth int) string {
	if !x.IsObjLike() || depth > 4 {
		return ""
	}
	found := ""
	x.Fields(func(k string, v jv.Raw) bool {
		if s, ok := v.Str(); ok && s != "" && parentKey.MatchString(k) {
			found = s
			return false
		}
		return true
	})
	if found != "" {
		return found
	}
	visit := func(v jv.Raw) bool {
		if r := findParent(v, depth+1); r != "" {
			found = r
			return false
		}
		return true
	}
	if x.IsArr() {
		x.Each(func(_ int, v jv.Raw) bool { return visit(v) })
	} else {
		x.Fields(func(_ string, v jv.Raw) bool { return visit(v) })
	}
	return found
}

// parsedArgs is `typeof a === 'string' ? JSON.parse(a) : a`; ok=false when the string is not JSON.
func parsedArgs(args jv.Raw) (jv.Raw, bool) {
	s, isStr := args.Str()
	if !isStr {
		return args, true
	}
	b := []byte(s)
	if !jsonValid(b) {
		return nil, false
	}
	return jv.Of(b), true
}

func callSummary(args jv.Raw) string {
	a, ok := parsedArgs(args)
	if !ok {
		return safe.Clip(args.S(), 100)
	}
	if !a.IsObjLike() {
		return ""
	}
	o := a.Obj()
	c := o.Get("cmd")
	if c.Nullish() {
		c = o.Get("command")
	}
	if c.IsArr() {
		return safe.Clip(kit.JoinArr(c, " "), 100)
	}
	if s, ok := c.Str(); ok {
		return safe.Clip(s, 100)
	}
	for _, k := range []string{"path", "file_path", "query", "url", "patch", "input"} {
		if s, ok := o.Get(k).Str(); ok {
			return safe.Clip(s, 100)
		}
	}
	return ""
}

func rlWindow(w jv.Raw, atMs float64) *event.LimitWindow {
	if !w.IsObjLike() {
		return nil
	}
	o := w.Obj()
	used, ok1 := o.Get("used_percent").Finite()
	minutes, ok2 := o.Get("window_minutes").Finite()
	if !ok1 || !ok2 || minutes <= 0 {
		return nil
	}
	used = math.Min(100, math.Max(0, used))
	out := &event.LimitWindow{UsedPct: used, WindowMinutes: minutes}
	if t, ok := safe.ToMs(o.Get("resets_at")); ok {
		out.ResetsAt = event.F(t)
	} else if rel, ok := o.Get("resets_in_seconds").Finite(); ok && rel >= 0 && !math.IsNaN(atMs) && !math.IsInf(atMs, 0) {
		out.ResetsAt = event.F(safe.JSRound(atMs + float64(rel*1000)))
	}
	return out
}

func rateLimitsOf(r jv.Raw, atMs float64) *event.LimitsReading {
	if !r.IsObjLike() {
		return nil
	}
	o := r.Obj()
	p := rlWindow(o.Get("primary"), atMs)
	s := rlWindow(o.Get("secondary"), atMs)
	if p == nil && s == nil {
		return nil
	}
	out := &event.LimitsReading{Provider: "codex", Primary: p, Secondary: s}
	if pt, ok := o.Get("plan_type").Str(); ok && planTypeRe.MatchString(pt) {
		l := strings.ToLower(pt)
		out.PlanType = &l
	}
	return out
}

func noteInput(st *state, ts float64) {
	if st.answered || !st.hasIn {
		st.inCount = 0
		st.hasIn = true
		st.answered = false
	}
	st.inCount++
	st.inTs, st.hasInTs = ts, true
}

func estimateFor(st *state, e *event.Event, ts float64, out int64) {
	ok := st.hasInTs && st.hasIn && st.inCount == 1 && !st.answered
	st.answered = true
	if !ok {
		return
	}
	gap := ts - st.inTs
	if gap > estMinGapMs && gap <= estMaxGapMs && out >= estMinOut {
		e.DurationMs = event.F(gap)
		e.SpeedBasis = "estimated"
	}
}

// patchFiles: files of an apply_patch passed directly or through any (joined) string argument.
func patchFiles(name string, args jv.Raw, cwd string) (out []string) {
	defer func() {
		if recover() != nil {
			out = []string{}
		}
	}()
	a := args
	if s, ok := args.Str(); ok {
		if jsonValid([]byte(s)) {
			a = jv.Of([]byte(s))
		}
	}
	if s, ok := a.Str(); ok {
		n := name
		if strings.Contains(s, "*** Begin Patch") {
			n = "apply_patch"
		}
		return kit.FilesFromToolInputString(n, s, cwd)
	}
	if !a.IsObjLike() {
		return []string{}
	}
	if direct := kit.FilesFromToolInput(name, a, cwd); len(direct) > 0 {
		return direct
	}
	out = []string{}
	check := func(v jv.Raw) bool {
		var t string
		var isStr bool
		if v.IsArr() {
			var parts []string
			v.Each(func(_ int, x jv.Raw) bool {
				if s, ok := x.Str(); ok {
					parts = append(parts, s)
				}
				return true
			})
			t, isStr = strings.Join(parts, "\n"), true
		} else {
			t, isStr = v.Str()
		}
		if isStr && strings.Contains(t, "*** Begin Patch") {
			out = kit.FilesFromToolInputString("apply_patch", t, cwd)
			return false
		}
		return true
	}
	if a.IsArr() {
		a.Each(func(_ int, v jv.Raw) bool { return check(v) })
	} else {
		seen := map[string]bool{}
		// Object.values: one value per key (the last duplicate), in first-occurrence order.
		var keys []string
		vals := map[string]jv.Raw{}
		a.Fields(func(k string, v jv.Raw) bool {
			if !seen[k] {
				seen[k] = true
				keys = append(keys, k)
			}
			vals[k] = v
			return true
		})
		for _, k := range keys {
			if !check(vals[k]) {
				break
			}
		}
	}
	return out
}

// failureText is the short error text of a failed call output, ok=false when it looks successful.
func failureText(p jv.Map) (string, bool) {
	out := p.Get("output")
	if p.Get("success").False() {
		if s, ok := out.Str(); ok {
			return s, true
		}
		return "failed", true
	}
	o := out
	if s, ok := out.Str(); ok && jsonValid([]byte(s)) {
		o = jv.Of([]byte(s))
	}
	if o.IsObjLike() {
		code, ok := o.Get("metadata").Get("exit_code").Num()
		if ok && code != 0 {
			ov := o.Get("output")
			if ov.Nullish() {
				return "exit " + jv.NumStr(code), true
			}
			return ov.JSString(), true
		}
		return "", false
	}
	if s, ok := out.Str(); ok {
		if m := exitCodeRe.FindStringSubmatch(jsx.Head(s, 400)); m != nil && jv.StrToNumber(m[1]) != 0 {
			return s, true
		}
	}
	return "", false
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
	stamp := ctx.MtimeMs
	if stamp == 0 {
		stamp = ctx.Now
	}
	if stamp == 0 {
		stamp = jsx.NowMs()
	}
	hint := ref.SessionHint
	if hint == "" && ref.Path != "" {
		hint = basenameExt(ref.Path, ".jsonl")
	}
	if hint == "" {
		hint = "unknown"
	}
	func() {
		defer func() {
			if recover() != nil {
				fs.Unknown++
			}
		}()
		for _, rec := range records {
			events = parseRecord(events, fs, st, rec, hint, stamp)
		}
	}()
	if fs.Recognized == 0 || ref.Kind == "mtime" {
		events = append(events, event.Event{Harness: ID, SessionID: hint, Ts: stamp, Key: ID + ":" + hint + ":mtime", Type: "session"})
	}
	return events
}

func parseRecord(events []event.Event, fs *adapters.FileState, st *state, rec adapters.Record, sid string, stamp float64) []event.Event {
	o := jv.Of(rec.Raw).Obj()
	if !o.OK() {
		fs.Unknown++
		return events
	}
	typ, ok := o.Get("type").Str()
	pr := o.Get("payload")
	if !ok || !knownTypes[typ] || !pr.IsObjLike() {
		fs.Unknown++
		return events
	}
	p := pr.Obj()
	ts, ok := safe.ToMs(o.Get("timestamp"))
	if !ok {
		if st.hasLastTs {
			ts = st.lastTs
		} else {
			ts = stamp
		}
	}
	st.lastTs, st.hasLastTs = ts, true
	base := event.Event{Harness: ID, SessionID: sid, Ts: ts, ParentSessionID: st.parent}
	seq := jv.NumStr(float64(rec.Offset))
	if ord := o.Get("ordinal"); !ord.Nullish() {
		seq = ord.JSString()
	}
	pre := ID + ":" + sid + ":"
	ev := func(key, typ string) event.Event {
		e := base
		e.Key = key
		e.Type = typ
		return e
	}
	ptype, ptypeIsStr := p.Get("type").Str()

	switch typ {
	case "session_meta":
		fs.Recognized++
		if s, ok := p.Get("model_provider").Str(); ok {
			st.provider = s
		}
		cwdRaw := p.Get("cwd")
		if s, ok := cwdRaw.Str(); ok && s != "" {
			st.cwd = s
		}
		gb := ""
		if g := p.Get("git"); g.IsObjLike() {
			if s, ok := g.Get("branch").Str(); ok && s != "" {
				gb = safe.Clip(s, 120)
			}
		}
		source := p.Get("source")
		sub := source.Get("subagent")
		par := p.Get("parent_thread_id").S()
		if par == "" && source.Truthy() {
			par = findParent(sub, 0)
		}
		if par != "" {
			st.parent = par
			base.ParentSessionID = par
		}
		if st.firstTs == 0 {
			if t, ok := safe.ToMs(p.Get("timestamp")); ok {
				st.firstTs = t
			} else {
				st.firstTs = ts
			}
		}
		e := ev(pre+"session", "session")
		e.Ts = st.firstTs
		e.Cwd = cwdRaw.S()
		e.Branch = gb
		e.Provider = st.provider
		if source.Truthy() && sub.Truthy() {
			e.AgentID = sid
		}
		if nick, ok := p.Get("agent_nickname").Str(); ok && nick != "" {
			if ap, ok := p.Get("agent_path").Str(); ok {
				nick += " " + ap
			}
			e.Title = safe.Clip(nick, 80)
		}
		events = append(events, e)
	case "turn_context":
		fs.Recognized++
		if s, ok := p.Get("cwd").Str(); ok && s != "" && st.cwd == "" {
			st.cwd = s
		}
		if m, ok := p.Get("model").Str(); ok && (!st.hasModel || m != st.model) {
			st.model, st.hasModel = m, true
			e := ev(pre+"model:"+seq, "model")
			e.Model = m
			e.Provider = st.provider
			events = append(events, e)
		}
	case "token_usage_record":
		fs.Recognized++
		if u := p.Get("usage"); u.IsObjLike() {
			st.hasRecords = true
			uo := u.Obj()
			cached := safe.CountRaw(uo.Get("cached_input_tokens"))
			rid := p.Get("response_id").S()
			if rid == "" {
				rid = seq
			}
			e := ev(pre+"resp:"+rid, "usage")
			if st.model != "" {
				e.Model = st.model
			}
			e.Provider = st.provider
			out := safe.CountRaw(uo.Get("output_tokens"))
			e.Tokens = &event.Tokens{In: max(0, safe.CountRaw(uo.Get("input_tokens"))-cached), Out: out, CacheRead: cached, CacheWrite: safe.CountRaw(uo.Get("cache_write_input_tokens"))}
			estimateFor(st, &e, ts, out)
			events = append(events, e)
		}
	case "event_msg":
		ts2 := p.Get("thread_settings")
		switch {
		case ptype == "thread_settings_applied" && ts2.Truthy() && ts2.Get("model").IsStr():
			fs.Recognized++
			if m := ts2.Get("model").S(); !st.hasModel || m != st.model {
				st.model, st.hasModel = m, true
				e := ev(pre+"model:"+seq, "model")
				e.Model = m
				e.Provider = st.provider
				events = append(events, e)
			}
		case ptype == "task_complete":
			fs.Recognized++
			tid := seq
			if s, ok := p.Get("turn_id").Str(); ok {
				tid = s
			}
			e := ev(pre+"end:"+tid, "end")
			e.StopReason = "end_turn"
			events = append(events, e)
		case ptype == "token_count" && tokenCountShape(p):
			fs.Recognized++
			if rl := rateLimitsOf(p.Get("rate_limits"), base.Ts); rl != nil {
				e := ev(pre+"rl:"+seq, "limits")
				e.Limits = rl
				events = append(events, e)
			}
			info := p.Get("info")
			if !info.IsObjLike() {
				return events
			}
			last := info.Get("last_token_usage")
			tot := info.Get("total_token_usage")
			total, hasTotal := tot.Get("total_tokens").Finite()
			if last.IsObjLike() && !st.hasRecords && !(hasTotal && st.hasTotal && total == st.lastTotal) {
				if hasTotal {
					st.lastTotal, st.hasTotal = total, true
				}
				uo := last.Obj()
				cached := safe.CountRaw(uo.Get("cached_input_tokens"))
				k := seq
				if tt := tot.Get("total_tokens"); tot.Truthy() && tt.Defined() {
					k = tt.JSString()
				}
				e := ev(pre+"tok:"+k, "usage")
				if st.model != "" {
					e.Model = st.model
				}
				e.Provider = st.provider
				out := safe.CountRaw(uo.Get("output_tokens"))
				e.Tokens = &event.Tokens{In: max(0, safe.CountRaw(uo.Get("input_tokens"))-cached), Out: out, CacheRead: cached, CacheWrite: safe.CountRaw(uo.Get("cache_write_input_tokens"))}
				estimateFor(st, &e, ts, out)
				events = append(events, e)
			}
		case ptypeIsStr:
			fs.Recognized++
		default:
			fs.Unknown++
		}
	case "response_item":
		fs.Recognized++
		switch {
		case ptype == "web_search_call":
			e := ev(pre+"tool:ws"+seq, "tool")
			e.Tool = &event.Tool{Name: "web_search", Summary: ""}
			events = append(events, e)
		case (ptype == "function_call" || ptype == "custom_tool_call") && p.Get("name").IsStr():
			name := p.Get("name").S()
			cargs := p.Get("arguments")
			if cargs.Nullish() {
				cargs = p.Get("input")
			}
			files := patchFiles(name, cargs, st.cwd)
			callID := p.Get("call_id").S()
			if callID != "" {
				if st.callNames == nil {
					st.callNames = kit.NewNameMap(callNamesMax)
				}
				st.callNames.Set(callID, name)
			}
			tid := seq
			if c := p.Get("call_id"); c.Truthy() {
				tid = c.JSString()
			} else if c := p.Get("id"); c.Truthy() {
				tid = c.JSString()
			}
			e := ev(pre+"tool:"+tid, "tool")
			e.CallID = callID
			t := &event.Tool{Name: name, Summary: callSummary(cargs), Sig: kit.ToolSig(name, cargs)}
			if len(files) > 0 {
				t.Files = files
			}
			e.Tool = t
			events = append(events, e)
		case (ptype == "function_call_output" || ptype == "custom_tool_call_output") && p.Get("call_id").S() != "":
			cid := p.Get("call_id").S()
			noteInput(st, ts)
			e := ev(pre+"res:"+cid, "progress")
			e.CallID = cid
			events = append(events, e)
			ft, failed := failureText(p)
			e = ev(pre+"tres:"+cid, "tool_result")
			e.CallID = cid
			e.OK = event.B(!failed)
			events = append(events, e)
			if failed {
				e = ev(pre+"err:"+cid, "tool_error")
				e.CallID = cid
				e.Sig = kit.ErrorSig(st.callNames.Get(cid), ft)
				events = append(events, e)
			}
		case ptype == "message" && (p.Get("role").S() == "assistant" || p.Get("role").S() == "user") && p.Get("content").IsArr():
			role := p.Get("role").S()
			content := p.Get("content")
			var kept, all []string
			content.Each(func(_ int, b jv.Raw) bool {
				t, ok := b.Get("text").Str()
				if !ok {
					all = append(all, "")
					return true
				}
				all = append(all, t)
				if !safe.IsInjectedWrapper(t) && !closingTagOnly.MatchString(jv.Trim(t)) {
					kept = append(kept, t)
				}
				return true
			})
			rawMsg := strings.Join(all, " ")
			if len(kept) > 0 {
				rawMsg = strings.Join(kept, " ")
			}
			var shown string
			var keep bool
			if role == "user" {
				shown, keep = CodexUserText(rawMsg)
			} else {
				shown, keep = rawMsg, !safe.IsInjectedWrapper(rawMsg)
			}
			if !keep {
				return events
			}
			text := safe.Clip(shown, 160)
			if text != "" && role == "user" {
				noteInput(st, ts)
			}
			if text != "" {
				e := ev(pre+role+":"+seq, "message")
				e.Role = role
				e.Text = text
				events = append(events, e)
			}
		}
	default:
		fs.Recognized++
	}
	return events
}

// tokenCountShape is `(p.info || p.rate_limits) && typeof (p.info || p.rate_limits) === 'object'`.
func tokenCountShape(p jv.Map) bool {
	x := p.Get("info")
	if !x.Truthy() {
		x = p.Get("rate_limits")
	}
	return x.IsObjLike()
}

// isAgentsMD is the JS AGENTS_MD test (Go's regexp caps repeat counts at 1000, so the {0,1024} bound is checked
// here: the directory part may be at most 1024 chars, not counting a trailing CR).
func isAgentsMD(s string) bool {
	m := agentsMD.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	if m[1] == "" {
		return true
	}
	dir := strings.TrimSuffix(m[1][len(" for "):], "\r")
	return jsx.Len(dir) <= 1024
}
