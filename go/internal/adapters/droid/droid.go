// Package droid ports src/adapters/droid.js: the Factory Droid CLI adapter.
//
// Confidence: FROM DOCS (Factory's CLI is closed source; the layout comes from community parsers).
// Source layout (read-only): <FACTORY_DIR | ~/.factory>/sessions/<cwd slug>/<uuid>.jsonl + <uuid>.settings.json.
// Never read: ~/.factory/settings.json, config.json, .env, anything outside sessions/.
//   - <uuid>.jsonl: {type:'session_start', id, title|sessionTitle, cwd, callingSessionId?} then
//     {type:'message', id, timestamp, message:{role, content:[text|thinking|tool_use|tool_result blocks]}}.
//   - <uuid>.settings.json (kind 'json'): {model, effectiveFactoryRouterModel:{modelId}, tokenUsage:{...}}:
//     CUMULATIVE per-session totals and the LATEST model only.
//
// Invariants: usage is one replace-by-key event `droid:<id>:usage`; the parent link (callingSessionId) is
// explicit; thinking tokens count as output. Pure; never panics out.
package droid

import (
	"strconv"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/cline"
	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "droid"

func str(r jv.Raw) (string, bool) {
	s, ok := r.Str()
	return s, ok && s != ""
}

// stemOf is basename(p) minus a trailing .settings.json, then minus a trailing .jsonl.
func stemOf(p string) string {
	b := cline.Basename(p)
	b = strings.TrimSuffix(b, ".settings.json")
	return strings.TrimSuffix(b, ".jsonl")
}

type adapter struct{}

// New returns the Factory Droid adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string                      { return ID }
func (adapter) Label() string                   { return "Factory Droid" }
func (adapter) Color() string                   { return "#fb923c" }
func (adapter) Confidence() string              { return "from docs" }
func (adapter) Roots(env adapters.Env) []string { return safe.AdapterRoots(ID, env) }

func (adapter) Detect(env adapters.Env) adapters.Detect {
	return kit.DetectRoots(ID, env, kit.DetectOpts{
		Present:    "Factory sessions directory present (layout from community parsers, not run against real files)",
		Absent:     "no ~/.factory/sessions directory",
		Confidence: "from docs",
	})
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile, _ string) *adapters.SourceRef {
		kind := "json"
		if strings.HasSuffix(f.Path, ".jsonl") {
			kind = "jsonl"
		}
		return &adapters.SourceRef{Kind: kind, SessionHint: stemOf(f.Path)}
	}, 0)
}

type state struct {
	hasLastTs bool
	lastTs    float64
	parent    string
	firstTs   float64 // 0 = unset (JS !st.firstTs)
}

var toolArgKeys = []string{"command", "file_path", "path", "pattern", "query", "url", "description"}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	if ctx == nil {
		ctx = &adapters.ParseCtx{}
	}
	fs := ctx.FileState
	if fs == nil {
		fs = &adapters.FileState{}
	}
	st, ok := fs.X.(*state)
	if !ok {
		st = &state{}
		fs.X = st
	}
	stamp := ctx.MtimeMs
	if stamp == 0 {
		stamp = ctx.Now
	}
	if stamp == 0 {
		stamp = jsx.NowMs()
	}
	sid := ref.SessionHint
	if sid == "" {
		p := ref.Path
		if p == "" {
			p = "unknown"
		}
		sid = stemOf(p)
	}
	isSettings := strings.HasSuffix(ref.Path, ".settings.json")
	func() {
		defer func() {
			if recover() != nil {
				fs.Unknown++
			}
		}()
		for _, rec := range records {
			o := jv.Of(rec.Raw).Obj()
			if !o.OK() {
				fs.Unknown++
				continue
			}
			if isSettings {
				events = settings(events, fs, o, sid, stamp)
				continue
			}
			events = record(events, fs, st, o, rec, sid, stamp)
		}
	}()
	if fs.Recognized == 0 || ref.Kind == "mtime" {
		events = append(events, kit.MtimeEvent(ID, sid, stamp))
	}
	return events
}

func settings(events []event.Event, fs *adapters.FileState, o jv.Map, sid string, stamp float64) []event.Event {
	tu := o.Get("tokenUsage").Obj()
	routed := ""
	if r := o.Get("effectiveFactoryRouterModel"); r.IsObj() {
		routed, _ = str(r.Get("modelId"))
	}
	var model string
	if o.Get("model").S() == "auto" {
		model = routed
	} else {
		model, _ = str(o.Get("model"))
	}
	if !tu.OK() && model == "" {
		fs.Unknown++
		return events
	}
	fs.Recognized++
	if model != "" {
		events = append(events, event.Event{Harness: ID, SessionID: sid, Ts: stamp, Key: ID + ":" + sid + ":model", Type: "model", Model: model})
	}
	if tu.OK() {
		events = append(events, event.Event{Harness: ID, SessionID: sid, Ts: stamp, Key: ID + ":" + sid + ":usage", Type: "usage", Model: model,
			Tokens: &event.Tokens{
				In:         safe.CountRaw(tu.Get("inputTokens")),
				Out:        safe.CountRaw(tu.Get("outputTokens")) + safe.CountRaw(tu.Get("thinkingTokens")),
				CacheRead:  safe.CountRaw(tu.Get("cacheReadTokens")),
				CacheWrite: safe.CountRaw(tu.Get("cacheCreationTokens")),
			}})
	}
	return events
}

func record(events []event.Event, fs *adapters.FileState, st *state, o jv.Map, rec adapters.Record, sid string, stamp float64) []event.Event {
	ts, ok := kit.ToMs(o.Get("timestamp"))
	if !ok {
		if st.hasLastTs {
			ts = st.lastTs
		} else {
			ts = stamp
		}
	}
	st.hasLastTs, st.lastTs = true, ts
	ev := func(typ, key string) event.Event {
		return event.Event{Harness: ID, SessionID: sid, Ts: ts, ParentSessionID: st.parent, Type: typ, Key: ID + ":" + sid + ":" + key}
	}
	typ := o.Get("type").S()
	msg := o.Get("message")
	switch {
	case typ == "session_start":
		fs.Recognized++
		if c, ok := str(o.Get("callingSessionId")); ok && c != sid {
			st.parent = c
		}
		if st.firstTs == 0 {
			st.firstTs = ts
		}
		e := ev("session", "session")
		e.ParentSessionID = st.parent
		e.Ts = st.firstTs
		e.Cwd, _ = str(o.Get("cwd"))
		title, ok := str(o.Get("title"))
		if !ok {
			title, _ = str(o.Get("sessionTitle"))
		}
		if title != "" {
			e.Title = safe.Clip(title, 120)
		}
		events = append(events, e)
	case typ == "message" && msg.IsObj():
		fs.Recognized++
		m := msg.Obj()
		idk, ok := str(o.Get("id"))
		if !ok {
			idk = "o" + strconv.FormatInt(rec.Offset, 10)
		}
		role := m.Get("role").S()
		var sb strings.Builder
		block := func(bi int, b jv.Raw) {
			bm := b.Obj()
			if !bm.OK() {
				return
			}
			switch bm.Get("type").S() {
			case "text":
				if t, ok := bm.Get("text").Str(); ok {
					// Per block: an injected reminder block must not hide the real prompt in the block after it.
					if !safe.IsInjectedWrapper(t) {
						sb.WriteString(" ")
						sb.WriteString(t)
					}
				}
			case "tool_use":
				name, ok := str(bm.Get("name"))
				if !ok {
					return
				}
				in := bm.Get("input")
				sum := ""
				if in.IsObj() {
					im := in.Obj()
					for _, k := range toolArgKeys {
						if s, ok := str(im.Get(k)); ok {
							sum = s
							break
						}
					}
				}
				k, ok := str(bm.Get("id"))
				if !ok {
					k = idk + ":" + strconv.Itoa(bi) + ":" + name
				}
				e := ev("tool", "tool:"+k)
				e.Tool = &event.Tool{Name: name, Summary: safe.Clip(sum, 100)}
				events = append(events, e)
			}
		}
		content := m.Get("content")
		if content.IsArr() {
			content.Each(func(bi int, b jv.Raw) bool { block(bi, b); return true })
		} else if s, ok := content.Str(); ok {
			if !safe.IsInjectedWrapper(s) {
				sb.WriteString(" ")
				sb.WriteString(s)
			}
		}
		text := safe.Clip(sb.String(), 160)
		if text != "" && !strings.HasPrefix(text, "<system-reminder>") && (role == "user" || role == "assistant") {
			e := ev("message", role+":"+idk)
			e.Role, e.Text = role, text
			events = append(events, e)
		}
	default:
		fs.Unknown++
	}
	return events
}
