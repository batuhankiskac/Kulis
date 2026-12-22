// Package claude ports src/adapters/claude.js: the Claude Code adapter (pure parser).
//
// Source layout (read-only):
//
//	~/.claude/projects/<cwd-dashed>/<sessionId>.jsonl                          main sessions
//	~/.claude/projects/<cwd-dashed>/<sessionId>/subagents/**/agent-<id>.jsonl  subagent transcripts
//	~/.claude/projects/<cwd-dashed>/<sessionId>/subagents/workflows/<runId>/journal.jsonl
//	~/.claude/sessions/<pid>.json                                              liveness registry
//
// Invariants (see the JS file for the full notes): cwd comes from the records, never from the dashed directory
// name; usage keys are global per message id (claude:msg:<id>) so streaming snapshots and resumed copies replace
// instead of summing; subagent sessions are "agent-<id>" with the parent from the path; the speed estimate needs
// exactly one input seen in this parse state. Records are decoded field by field and never retained.
package claude

import (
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
const ID = "claude"

var knownTypes = map[string]bool{
	"user": true, "assistant": true, "summary": true, "ai-title": true, "custom-title": true, "system": true, "attachment": true,
	"queue-operation": true, "last-prompt": true, "file-history-snapshot": true, "cost-state": true, "progress": true,
	"agent-name": true, "pr-link": true, "mode": true, "permission-mode": true,
}

const (
	estMinGapMs  = 300
	estMaxGapMs  = 10 * 60000
	estMinOut    = 20
	scriptMax    = 256 * 1024
	scriptTries  = 6
	callNamesMax = 256
)

var argKeys = []string{"command", "file_path", "path", "pattern", "query", "url", "description", "prompt", "skill", "subject"}

var (
	journalPath  = regexp.MustCompile(`[\\/]([^\\/]+)[\\/]subagents[\\/]workflows[\\/]([^\\/]+)[\\/]journal\.jsonl$`)
	journalTypes = map[string]bool{"launched": true, "started": true, "result": true}
	runIDRe      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,80}$`)
	toolUseIDRe  = regexp.MustCompile(`<tool-use-id>[` + jv.SpaceClass + `]*([^<` + jv.SpaceClass + `]{1,80})[` + jv.SpaceClass + `]*</tool-use-id>`)
	workflowRun  = regexp.MustCompile(`subagents[\\/]workflows[\\/]([A-Za-z0-9_-]{1,80})`)
	hookRe       = regexp.MustCompile(`(?i)hook`)
	digitsJSON   = regexp.MustCompile(`^\d+\.json$`)
)

// pending tool results seen after an answer (see noteInput).
type pend struct {
	count int
	ts    float64
}

// state is the per-file parse state (FileState.X).
type state struct {
	hasLastTs      bool
	lastTs         float64
	hasFirstTs     bool
	firstTs        float64
	sessionEmitted bool
	cwd            string
	branch         string
	titled         bool
	callNames      *kit.NameMap

	pend     *pend
	hasIn    bool // inCount !== undefined
	inCount  int
	hasInTs  bool
	inTs     float64
	answered bool
	hasEst   bool
	estMid   string
	lastMid  string

	phasesDone  bool
	phasesTries int
}

type adapter struct{}

// New returns the Claude Code adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "Claude Code" }
func (adapter) Color() string      { return "#d97757" }
func (adapter) Confidence() string { return "verified" }

func projectsDir(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".claude", "projects")
}

func sessionsDir(env adapters.Env) string {
	if env.Home == "" {
		return ""
	}
	return filepath.Join(env.Home, ".claude", "sessions")
}

func (adapter) Roots(env adapters.Env) []string {
	if p := projectsDir(env); p != "" {
		return []string{p}
	}
	return []string{}
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	p := projectsDir(env)
	if p == "" || !safe.DirExists(p) {
		return adapters.Detect{State: "absent", Reason: "no ~/.claude/projects directory"}
	}
	return adapters.Detect{State: "ok", Reason: "projects directory present"}
}

func isJournalRel(rel []string) bool {
	return len(rel) == 6 && rel[2] == "subagents" && rel[3] == "workflows" && rel[5] == "journal.jsonl"
}

// basenameExt is path.basename(p, ext).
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
	root := projectsDir(env)
	if root == "" || !safe.DirExists(root) {
		return nil
	}
	files := safe.WalkFiles(root, safe.WalkOpts{
		MaxDepth:   opts.MaxDepth,
		MaxFiles:   opts.MaxFiles,
		MinMtimeMs: safe.CutoffMs(kit.SinceOf(opts), kit.NowOf(env)),
		Accept: func(rel []string, name string) bool {
			if !strings.HasSuffix(name, ".jsonl") {
				return false
			}
			if len(rel) == 2 || isJournalRel(rel) {
				return true
			}
			return len(rel) >= 4 && rel[2] == "subagents" && strings.HasPrefix(name, "agent-")
		},
	})
	out = make([]adapters.SourceRef, 0, len(files))
	for _, f := range files {
		b := basenameExt(f.Path, ".jsonl")
		switch {
		case len(f.Rel) == 2:
			out = append(out, adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: "jsonl", SessionHint: b})
		case isJournalRel(f.Rel):
			out = append(out, adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: "jsonl", SessionHint: f.Rel[1], RunHint: f.Rel[4], Home: env.Home})
		default:
			out = append(out, adapters.SourceRef{AdapterID: ID, Path: f.Path, Kind: "jsonl", SessionHint: b, ParentHint: f.Rel[1]})
		}
	}
	return out
}

// LiveHints reads only ^\d+\.json$ files of ~/.claude/sessions through the core's guarded reader.
func (adapter) LiveHints(env adapters.Env, readJSON adapters.ReadJSON) (out []adapters.LiveHint) {
	defer func() { recover() }()
	d := sessionsDir(env)
	if d == "" || !safe.DirExists(d) || readJSON == nil {
		return nil
	}
	entries, err := safe.ReadDir(d)
	if err != nil {
		return nil
	}
	for _, e := range entries {
		name := e.Name()
		if !digitsJSON.MatchString(name) {
			continue
		}
		j := jv.Of(readJSON(filepath.Join(d, name)))
		if !j.IsObjLike() {
			continue
		}
		sid, ok := j.Get("sessionId").Str()
		if !ok {
			continue
		}
		pidRaw := j.Get("pid")
		var pid float64
		if pidRaw.Nullish() {
			pid = jv.StrToNumber(name[:len(name)-5])
		} else {
			pid = pidRaw.ToNumber()
		}
		if pid != float64(int64(pid)) || pid <= 0 || pid > 1<<53 {
			continue
		}
		h := adapters.LiveHint{SessionID: sid, Pid: int(pid)}
		if s, ok := j.Get("status").Str(); ok {
			h.RegistryStatus = s
		}
		if t, ok := safe.ToMs(j.Get("updatedAt")); ok {
			h.UpdatedAt = t
		}
		out = append(out, h)
	}
	return out
}

func toolSummary(input jv.Raw) string {
	if !input.IsObjLike() {
		return ""
	}
	o := input.Obj()
	for _, k := range argKeys {
		if s, ok := o.Get(k).Str(); ok && s != "" {
			return safe.Clip(s, 100)
		}
	}
	return ""
}

// textOf joins the text blocks of a message content (or returns a string content as is).
func textOf(content jv.Raw, skipInjected bool) string {
	if s, ok := content.Str(); ok {
		return s
	}
	if !content.IsArr() {
		return ""
	}
	var sb strings.Builder
	n := 0
	content.Each(func(_ int, b jv.Raw) bool {
		if b.Get("type").S() != "text" || !b.Get("type").IsStr() {
			return true
		}
		t, ok := b.Get("text").Str()
		if !ok || (skipInjected && safe.IsInjectedWrapper(t)) {
			return true
		}
		if n > 0 {
			sb.WriteByte(' ')
		}
		sb.WriteString(t)
		n++
		return true
	})
	return sb.String()
}

// notifiedCall is the <tool-use-id> of a background-task completion notice, or "".
func notifiedCall(text string) string {
	if !strings.HasPrefix(text, "<task-notification>") {
		return ""
	}
	m := toolUseIDRe.FindStringSubmatch(jsx.Head(text, 1200))
	if m == nil {
		return ""
	}
	return m[1]
}

// noteInput records one input to the model for the speed estimate (see the JS notes).
func noteInput(st *state, ts float64, n int, isResult bool) {
	if isResult && st.answered {
		if st.pend == nil {
			st.pend = &pend{count: 0, ts: ts}
		}
		st.pend.count += n
		st.pend.ts = ts
		return
	}
	st.pend = nil
	if st.answered || !st.hasIn {
		st.inCount = 0
		st.hasIn = true
		st.answered = false
		st.hasEst = false
	}
	st.inCount += n
	st.inTs = ts
	st.hasInTs = true
}

// truthyStr is `x || fallback` for a JSON value used in a template literal.
func truthyStr(r jv.Raw, fallback string) string {
	if r.Truthy() {
		return r.JSString()
	}
	return fallback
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

func fallbackTs(ctx *adapters.ParseCtx) float64 {
	if ctx.MtimeMs != 0 {
		return ctx.MtimeMs
	}
	if ctx.Now != 0 {
		return ctx.Now
	}
	return jsx.NowMs()
}

// readRunPhases reads the phase titles of one workflow run from <sid>/workflows/scripts/*-<runId>.js (text only,
// guard-checked, size-capped); nil when none.
func readRunPhases(jp, runID, home string) (titles []string) {
	defer func() {
		if recover() != nil {
			titles = nil
		}
	}()
	if !runIDRe.MatchString(runID) || home == "" {
		return nil
	}
	sidDir := filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(jp))))
	d := filepath.Join(sidDir, "workflows", "scripts")
	entries, err := safe.ReadDir(d)
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		n := e.Name()
		if strings.HasSuffix(n, "-"+runID+".js") || n == runID+".js" {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	for _, n := range names {
		p := filepath.Join(d, n)
		if safe.AssertReadable(ID, p, adapters.Env{Home: home}) != nil {
			return nil
		}
		fi, err := os.Stat(p)
		if err != nil {
			return nil
		}
		if !fi.Mode().IsRegular() || fi.Size() > scriptMax { // reading a FIFO would block forever
			continue
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return nil
		}
		if t := kit.ParseWorkflowMeta(string(b)); t != nil {
			return t
		}
	}
	return nil
}

func parseJournal(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx, fs *adapters.FileState, st *state) []event.Event {
	var events []event.Event
	m := journalPath.FindStringSubmatch(ref.Path)
	if m == nil {
		return events
	}
	sid, runID := m[1], m[2]
	ts := fallbackTs(ctx)
	base := func() event.Event { return event.Event{Harness: ID, SessionID: sid, Ts: ts} }
	if !st.phasesDone && st.phasesTries < scriptTries {
		st.phasesTries++
		if phases := readRunPhases(ref.Path, runID, ref.Home); phases != nil {
			st.phasesDone = true
			e := base()
			e.Key = ID + ":" + sid + ":wf:" + runID + ":meta"
			e.Type = "progress"
			e.Heartbeat = true
			e.Plan = &event.Plan{Source: "workflow", Op: "phase", RunID: runID, Phases: phases, HasPhases: true}
			events = append(events, e)
		}
	}
	for _, rec := range records {
		o := jv.Of(rec.Raw)
		if !o.IsObj() {
			fs.Unknown++
			continue
		}
		om := o.Obj()
		typ, ok := om.Get("type").Str()
		if !ok || !journalTypes[typ] {
			fs.Unknown++
			continue
		}
		j := &event.Journal{Type: typ}
		if s, ok := om.Get("phase").Str(); ok {
			j.Phase = kit.CleanPlanText(s, 0)
		}
		if s, ok := om.Get("label").Str(); ok {
			j.Label = kit.CleanPlanText(s, 60)
		}
		if s, ok := om.Get("agentId").Str(); ok {
			j.AgentID = kit.CleanPlanText(s, 60)
		}
		e := base()
		e.Key = ID + ":" + sid + ":wf:" + runID + ":" + jv.NumStr(float64(rec.Offset))
		e.Type = "progress"
		e.Heartbeat = true
		e.Plan = &event.Plan{Source: "workflow", Op: "phase", RunID: runID, Journal: j}
		events = append(events, e)
	}
	return events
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
	if ref.Path != "" && ref.ParentHint == "" && journalPath.MatchString(ref.Path) {
		return parseJournal(ref, records, ctx, fs, st)
	}
	isSub := ref.ParentHint != ""
	hint := ref.SessionHint
	if hint == "" && ref.Path != "" {
		hint = basenameExt(ref.Path, ".jsonl")
	}
	fb := fallbackTs(ctx)
	for _, rec := range records {
		o := jv.Of(rec.Raw).Obj()
		if !o.OK() {
			fs.Unknown++
			continue
		}
		typ, ok := o.Get("type").Str()
		if !ok || !knownTypes[typ] {
			fs.Unknown++
			continue
		}
		sid := hint
		if sid == "" {
			if s, ok := o.Get("sessionId").Str(); ok {
				sid = s
			}
		}
		if sid == "" {
			fs.Unknown++
			continue
		}
		msg := o.Get("message")
		if typ == "assistant" && !msg.IsObjLike() {
			fs.Unknown++
			continue
		}
		ts, ok := safe.ToMs(o.Get("timestamp"))
		if !ok {
			if st.hasLastTs {
				ts = st.lastTs
			} else {
				ts = fb
			}
		}
		st.lastTs, st.hasLastTs = ts, true
		base := event.Event{Harness: ID, SessionID: sid, Ts: ts}
		if isSub {
			base.ParentSessionID = ref.ParentHint
			base.AgentID = sid
		}
		off := jv.NumStr(float64(rec.Offset))
		uuid := o.Get("uuid")
		recKey := truthyStr(uuid, "o"+off) // o.uuid || `o${off}`
		ev := func(key, typ string) event.Event {
			e := base
			e.Key = key
			e.Type = typ
			return e
		}
		pre := ID + ":" + sid + ":"

		// Session header: first record, and again when the cwd first becomes known or the branch changes.
		cwd := o.Get("cwd").S()
		if !st.hasFirstTs {
			st.firstTs, st.hasFirstTs = ts, true
		}
		branch := ""
		if gb, ok := o.Get("gitBranch").Str(); ok && gb != "" && gb != "HEAD" {
			branch = safe.Clip(gb, 120)
		}
		if !st.sessionEmitted || (cwd != "" && st.cwd == "") || (branch != "" && branch != st.branch) {
			if cwd != "" {
				st.cwd = cwd
			}
			if branch != "" {
				st.branch = branch
			}
			st.sessionEmitted = true
			e := ev(pre+"session", "session")
			e.Ts = st.firstTs
			e.Cwd = st.cwd
			e.Branch = st.branch
			events = append(events, e)
		}

		switch typ {
		case "summary", "ai-title", "custom-title":
			field := map[string]string{"summary": "summary", "ai-title": "aiTitle", "custom-title": "customTitle"}[typ]
			if s, ok := o.Get(field).Str(); ok {
				e := ev(pre+"title", "title")
				e.Title = safe.Clip(s, 120)
				events = append(events, e)
			}
		case "assistant":
			events = parseAssistant(events, st, o, msg, base, ev, pre, sid, off, isSub, ts)
		case "queue-operation":
			if c, ok := o.Get("content").Str(); ok {
				if cid := notifiedCall(c); cid != "" {
					e := ev(pre+"plan:q:"+recKey, "progress")
					e.Heartbeat = true
					e.Plan = &event.Plan{Source: "agents", Op: "finish", CallID: cid}
					events = append(events, e)
				}
			}
		case "progress":
			dt := ""
			if d := o.Get("data"); d.IsObjLike() {
				dt = d.Get("type").S()
			}
			e := ev(pre+"prog:"+recKey, "progress")
			e.CallID = o.Get("parentToolUseID").S()
			if hookRe.MatchString(dt) {
				e.Heartbeat = true
			} else {
				e.ToolStarted = true
			}
			events = append(events, e)
		case "user":
			if o.Get("isMeta").Truthy() || o.Get("isCompactSummary").True() {
				continue
			}
			content := msg.Get("content")
			rawText := textOf(content, false)
			shownText := textOf(content, true)
			text := safe.Clip(shownText, 160)
			if ncid := notifiedCall(rawText); ncid != "" {
				e := ev(pre+"plan:n:"+recKey, "progress")
				e.Heartbeat = true
				e.Plan = &event.Plan{Source: "agents", Op: "finish", CallID: ncid}
				events = append(events, e)
			}
			if text == "" || safe.IsInjectedWrapper(shownText) {
				if !content.IsArr() {
					continue
				}
				var rs []jv.Raw
				content.Each(func(_ int, b jv.Raw) bool {
					if b.Get("type").S() == "tool_result" && b.Get("type").IsStr() {
						rs = append(rs, b)
					}
					return true
				})
				if len(rs) > 0 {
					noteInput(st, ts, len(rs), true)
				}
				for i, b := range rs {
					rk := recKey
					if i > 0 {
						rk += ":" + jv.NumStr(float64(i))
					}
					bo := b.Obj()
					cid := bo.Get("tool_use_id").S()
					isErr := bo.Get("is_error").True()
					e := ev(pre+"res:"+rk, "progress")
					e.CallID = cid
					events = append(events, e)
					e = ev(pre+"tres:"+rk, "tool_result")
					e.CallID = cid
					e.OK = event.B(!isErr)
					events = append(events, e)
					bc := bo.Get("content")
					resText := func() string {
						t := textOf(bc, false)
						if t == "" {
							t = bc.S()
						}
						return t
					}
					if cid != "" && st.callNames.Get(cid) == "Workflow" {
						if rm := workflowRun.FindStringSubmatch(jsx.Head(resText(), 4000)); rm != nil {
							e = ev(pre+"plan:wf:"+rk, "progress")
							e.Heartbeat = true
							e.Plan = &event.Plan{Source: "workflow", Op: "phase", RunID: rm[1], CallID: cid}
							events = append(events, e)
						}
					}
					if isErr {
						tn := ""
						if cid != "" {
							tn = st.callNames.Get(cid)
						}
						e = ev(pre+"err:"+rk, "tool_error")
						e.CallID = cid
						e.Sig = kit.ErrorSig(tn, resText())
						events = append(events, e)
					}
				}
				continue
			}
			noteInput(st, ts, 1, false)
			e := ev(pre+"user:"+recKey, "message")
			e.Role = "user"
			e.Text = text
			events = append(events, e)
			if isSub && !st.titled {
				st.titled = true
				e = ev(pre+"title", "title")
				e.Title = safe.Clip(text, 80)
				events = append(events, e)
			}
		}
	}
	return events
}

func parseAssistant(events []event.Event, st *state, o jv.Map, msg jv.Raw, base event.Event, ev func(string, string) event.Event, pre, sid, off string, isSub bool, ts float64) []event.Event {
	m := msg.Obj()
	mID := m.Get("id").S()
	reqID := o.Get("requestId").S()
	mid := mID
	if mid == "" {
		mid = reqID
	}
	if mid == "" {
		mid = truthyStr(o.Get("uuid"), "o"+off)
	}
	gid := mID
	if gid == "" {
		gid = reqID
	}
	model, hasModel := m.Get("model").Str()
	u := m.Get("usage")
	if u.IsObjLike() && !(hasModel && model == "<synthetic>") {
		uo := u.Obj()
		outTok := safe.CountRaw(uo.Get("output_tokens"))
		hasEst := false
		est := 0.0
		if st.pend != nil && mid != st.lastMid {
			st.inCount = st.pend.count
			st.hasIn = true
			st.inTs, st.hasInTs = st.pend.ts, true
			st.answered = false
			st.hasEst = false
			st.pend = nil
		}
		if st.hasInTs && st.hasIn && st.inCount == 1 && (!st.hasEst || st.estMid == mid) {
			st.estMid, st.hasEst = mid, true
			gap := ts - st.inTs
			if gap > estMinGapMs && gap <= estMaxGapMs && outTok >= estMinOut {
				est, hasEst = gap, true
			}
		}
		st.answered = true
		st.lastMid = mid
		key := pre + "msg:" + mid
		if gid != "" {
			key = ID + ":msg:" + gid
		}
		e := ev(key, "usage")
		if !isSub {
			if cs, ok := o.Get("sessionId").Str(); ok && cs != "" && cs != sid {
				e.CopiedFrom = jsx.Head(cs, 200)
			}
		}
		e.Model = model
		e.Provider = "anthropic"
		tk := &event.Tokens{
			In:         safe.CountRaw(uo.Get("input_tokens")),
			Out:        outTok,
			CacheRead:  safe.CountRaw(uo.Get("cache_read_input_tokens")),
			CacheWrite: safe.CountRaw(uo.Get("cache_creation_input_tokens")),
		}
		if h := safe.CountRaw(uo.Get("cache_creation").Get("ephemeral_1h_input_tokens")); h > 0 {
			tk.CacheWrite1h = min(h, tk.CacheWrite)
		}
		e.Tokens = tk
		if sr, ok := m.Get("stop_reason").Str(); ok {
			e.StopReason = sr
		}
		if hasEst {
			e.DurationMs = event.F(est)
			e.SpeedBasis = "estimated"
		}
		events = append(events, e)
	}
	content := m.Get("content")
	if content.IsArr() {
		content.Each(func(_ int, b jv.Raw) bool {
			bo := b.Obj()
			if !bo.OK() || bo.Get("type").S() != "tool_use" || !bo.Get("type").IsStr() {
				return true
			}
			name, ok := bo.Get("name").Str()
			if !ok {
				return true
			}
			idRaw := bo.Get("id")
			tid := truthyStr(idRaw, mid+":"+off)
			id := idRaw.S()
			input := bo.Get("input")
			files := kit.FilesFromToolInput(name, input, st.cwd)
			if id != "" {
				if st.callNames == nil {
					st.callNames = kit.NewNameMap(callNamesMax)
				}
				st.callNames.Set(id, name)
			}
			var plan *event.Plan
			if name == "Agent" || name == "Task" {
				if input.IsObjLike() && input.Get("run_in_background").True() && id != "" {
					plan = &event.Plan{Source: "agents", Op: "upsert", CallID: id, Bg: true}
				}
			} else {
				plan = kit.NormalizePlan(name, input)
			}
			e := ev(pre+"tool:"+tid, "tool")
			e.CallID = id
			t := &event.Tool{Name: name, Summary: toolSummary(input), Sig: kit.ToolSig(name, input)}
			if len(files) > 0 {
				t.Files = files
			}
			e.Tool = t
			e.Plan = plan
			events = append(events, e)
			if input.IsObjLike() {
				if cmd, ok := input.Get("command").Str(); ok {
					for i, h := range safe.SpawnedHarnesses(cmd) {
						se := ev(pre+"spawn:"+tid+":"+jv.NumStr(float64(i)), "spawn")
						se.Spawn = &event.Spawn{Harness: h}
						events = append(events, se)
					}
				}
			}
			return true
		})
	}
	if text := safe.Clip(textOf(content, false), 160); text != "" {
		e := ev(pre+"text:"+truthyStr(o.Get("uuid"), mid+":"+off), "message")
		e.Role = "assistant"
		e.Text = text
		events = append(events, e)
	}
	return events
}
