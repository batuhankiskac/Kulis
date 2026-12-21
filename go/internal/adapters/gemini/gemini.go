// Package gemini ports src/adapters/gemini.js: the Gemini CLI adapter (pure parser; JSONL envelope verified on
// real files, assistant token fields from docs). Do not confuse with Antigravity (agy), which also lives under
// ~/.gemini.
//
// Source layout (read-only): <GEMINI_CLI_HOME or ~>/.gemini/tmp/<project>/chats/
//
//	session-<YYYY-MM-DDTHH-mm>-<id8>.jsonl     append-only JSONL
//	session-....json                           legacy whole document (kind json)
//	<parentSessionId>/<subagentSessionId>.jsonl subagent transcripts (parent link = directory name)
//
// A gemini message is re-appended whole when it gains tool calls/tokens, so keys are per message id.
// tokens.input includes tokens.cached; thoughts/tool tokens are billed as output.
package gemini

import (
	"math"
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
const ID = "gemini"

var msgTypes = map[string]bool{"user": true, "info": true, "error": true, "warning": true, "gemini": true}

var argKeys = []string{"command", "file_path", "absolute_path", "path", "pattern", "query", "url", "prompt", "description"}

var (
	nameRe = regexp.MustCompile(`^session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-(?:\d+-)?([A-Za-z0-9]{1,8})$`)
	extRe  = regexp.MustCompile(`\.jsonl?$`)
)

func argSummary(a jv.Raw) string {
	if !a.IsObj() {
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

func textOf(c jv.Raw) string {
	if s, ok := c.Str(); ok {
		return s
	}
	if c.IsArr() {
		var parts []string
		c.Each(func(_ int, p jv.Raw) bool {
			if p.IsObj() {
				parts = append(parts, p.Get("text").S())
			} else {
				parts = append(parts, p.S())
			}
			return true
		})
		return strings.Join(parts, " ")
	}
	if c.IsObj() {
		return c.Get("text").S()
	}
	return ""
}

type adapter struct{}

// New returns the gemini adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string    { return ID }
func (adapter) Label() string { return "Gemini CLI" }
func (adapter) Color() string { return "#60a5fa" }
func (adapter) Confidence() string {
	return "partly verified (envelope real, token fields from docs)"
}

func (adapter) Roots(env adapters.Env) []string {
	r := safe.AdapterRoots(ID, env)
	if r == nil {
		return []string{}
	}
	return r
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	return kit.DetectRoots(ID, env, kit.DetectOpts{
		Present:    "Gemini CLI tmp directory present (JSONL envelope verified on real files; assistant token fields from docs)",
		Absent:     "no ~/.gemini/tmp directory",
		Confidence: "partly verified",
	})
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile, _ string) *adapters.SourceRef {
		name := f.Rel[len(f.Rel)-1]
		stem := extRe.ReplaceAllString(name, "")
		nested := len(f.Rel) == 4 // <slug>/chats/<parent>/<sub>.jsonl
		ref := &adapters.SourceRef{Kind: "json", SessionHint: stem}
		if strings.HasSuffix(name, ".jsonl") {
			ref.Kind = "jsonl"
		}
		if nested {
			ref.ParentHint = f.Rel[2]
		} else if m := nameRe.FindStringSubmatch(stem); m != nil {
			ref.SessionHint = m[1]
		}
		return ref
	}, 0)
}

type state struct {
	sid            string
	hasLastTs      bool
	lastTs         float64
	hasFirstTs     bool
	firstTs        float64
	sessionEmitted bool
	model          string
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

// baseName is path.basename for a POSIX path.
func baseName(p string) string {
	p = strings.TrimRight(p, "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		p = p[i+1:]
	}
	return p
}

type parser struct {
	ref    adapters.SourceRef
	fs     *adapters.FileState
	st     *state
	stamp  float64
	hint   string
	events []event.Event
}

func (p *parser) sidNow() string {
	if p.st.sid != "" {
		return p.st.sid
	}
	return p.hint
}

func (p *parser) lastOrStamp() float64 {
	if p.st.hasLastTs {
		return p.st.lastTs
	}
	return p.stamp
}

func (p *parser) meta(o jv.Map) {
	st := p.st
	if s := o.Get("sessionId").S(); s != "" {
		st.sid = s
	}
	sid := p.sidNow()
	ts, ok := safe.ToMs(o.Get("startTime"))
	if !ok {
		ts, ok = safe.ToMs(o.Get("lastUpdated"))
	}
	if !ok {
		ts = p.lastOrStamp()
	}
	if !st.hasFirstTs || st.firstTs == 0 {
		st.firstTs, st.hasFirstTs = ts, true
	}
	// A plain absolute directory, POSIX (/x) or Windows (C:\x): uriToPath returns those unchanged.
	dir := ""
	o.Get("directories").Each(func(_ int, d jv.Raw) bool {
		s, ok := d.Str()
		if !ok {
			return true
		}
		if q, ok := kit.URIToPath(s); ok && q == s {
			dir = s
			return false
		}
		return true
	})
	p.events = append(p.events, event.Event{Harness: ID, SessionID: sid, Ts: st.firstTs, ParentSessionID: p.ref.ParentHint,
		Key: ID + ":" + sid + ":session", Type: "session", Cwd: dir})
	if s := o.Get("summary").S(); s != "" {
		p.events = append(p.events, event.Event{Harness: ID, SessionID: sid, Ts: ts, Key: ID + ":" + sid + ":title", Type: "title", Title: safe.Clip(s, 120)})
	}
	p.fs.Recognized++
}

func (p *parser) message(o jv.Map, offset string) {
	st := p.st
	sid := p.sidNow()
	ts, ok := safe.ToMs(o.Get("timestamp"))
	if !ok {
		ts = p.lastOrStamp()
	}
	st.lastTs, st.hasLastTs = ts, true
	ev := func(key, typ string) event.Event {
		return event.Event{Harness: ID, SessionID: sid, Ts: ts, ParentSessionID: p.ref.ParentHint, Key: key, Type: typ}
	}
	idk := o.Get("id").S()
	if idk == "" {
		idk = "o" + offset
	}
	pre := ID + ":" + sid + ":"
	p.fs.Recognized++
	if !st.sessionEmitted {
		st.sessionEmitted = true
		e := ev(pre+"session", "session")
		if st.hasFirstTs {
			e.Ts = st.firstTs
		}
		p.events = append(p.events, e)
	}
	typ := o.Get("type").S()
	model := o.Get("model").S()
	if typ == "gemini" {
		if t := o.Get("tokens"); t.IsObj() {
			tm := t.Obj()
			cached := safe.CountRaw(tm.Get("cached"))
			e := ev(pre+"msg:"+idk, "usage")
			e.Model = model
			e.Tokens = &event.Tokens{
				In:        int64(math.Max(0, float64(safe.CountRaw(tm.Get("input"))-cached))),
				Out:       safe.CountRaw(tm.Get("output")) + safe.CountRaw(tm.Get("thoughts")) + safe.CountRaw(tm.Get("tool")),
				CacheRead: cached,
			}
			p.events = append(p.events, e)
		} else if model != "" && model != st.model {
			st.model = model
			e := ev(pre+"model:"+idk, "model")
			e.Model = model
			p.events = append(p.events, e)
		}
		o.Get("toolCalls").Each(func(i int, c jv.Raw) bool {
			if !c.IsObj() {
				return true
			}
			cm := c.Obj()
			name := cm.Get("name").S()
			if name == "" {
				return true
			}
			id := cm.Get("id").S()
			if id == "" {
				id = idk + ":" + jv.NumStr(float64(i))
			}
			e := ev(pre+"tool:"+id, "tool")
			e.Tool = &event.Tool{Name: name, Summary: argSummary(cm.Get("args"))}
			p.events = append(p.events, e)
			return true
		})
	}
	if typ == "gemini" || typ == "user" {
		if text := safe.Clip(textOf(o.Get("content")), 160); text != "" {
			role := "assistant"
			if typ == "user" {
				role = "user"
			}
			e := ev(pre+typ+":"+idk, "message")
			e.Role = role
			e.Text = text
			p.events = append(p.events, e)
		}
	}
}

func isMsg(m jv.Raw) bool {
	if !m.IsObj() {
		return false
	}
	t, ok := m.Get("type").Str()
	return ok && msgTypes[t]
}

func (p *parser) record(rec adapters.Record) {
	r := jv.Of(rec.Raw)
	if !r.IsObj() {
		p.fs.Unknown++
		return
	}
	o := r.Obj()
	off := jv.NumStr(float64(rec.Offset))
	_, isType := o.Get("type").Str()
	switch {
	case o.Get("messages").IsArr():
		// legacy whole-document session
		p.meta(o)
		o.Get("messages").Each(func(i int, m jv.Raw) bool {
			if isMsg(m) {
				p.message(m.Obj(), jv.NumStr(float64(i)))
			} else {
				p.fs.Unknown++
			}
			return true
		})
	case o.Get("sessionId").Truthy() && !o.Get("type").Truthy():
		p.meta(o)
	case isType && msgTypes[o.Get("type").S()]:
		p.message(o, off)
	case o.Get("$set").Defined() || o.Get("$patch").Defined() || o.Get("$rewindTo").Defined():
		p.fs.Recognized++
		set := o.Get("$set")
		if set.IsObj() && set.Get("messages").IsArr() {
			// Deprecated-but-real form seen on actual files: the whole message list arrives in one $set line.
			set.Get("messages").Each(func(i int, m jv.Raw) bool {
				if isMsg(m) {
					p.message(m.Obj(), off+"."+jv.NumStr(float64(i)))
				} else {
					p.fs.Unknown++
				}
				return true
			})
		}
		if set.IsObj() {
			if s := set.Get("summary").S(); s != "" {
				sid := p.sidNow()
				p.events = append(p.events, event.Event{Harness: ID, SessionID: sid, Ts: p.lastOrStamp(), Key: ID + ":" + sid + ":title", Type: "title", Title: safe.Clip(s, 120)})
			}
		}
	default:
		p.fs.Unknown++
	}
}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	if ctx == nil {
		ctx = &adapters.ParseCtx{}
	}
	fs, st := stateOf(ctx)
	p := &parser{ref: ref, fs: fs, st: st, stamp: stampOf(ctx), hint: ref.SessionHint}
	if p.hint == "" {
		path := ref.Path
		if path == "" {
			path = "unknown"
		}
		p.hint = extRe.ReplaceAllString(baseName(path), "")
	}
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
		e := kit.MtimeEvent(ID, p.sidNow(), p.stamp)
		e.ParentSessionID = ref.ParentHint
		p.events = append(p.events, e)
	}
	return p.events
}
