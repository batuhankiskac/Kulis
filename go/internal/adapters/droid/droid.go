// Package droid: the Factory Droid CLI adapter.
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
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jv"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "droid"

// stemOf is basename(p) minus a trailing .settings.json, then minus a trailing .jsonl.
func stemOf(p string) string {
	b := kit.Basename(p)
	b = strings.TrimSuffix(b, ".settings.json")
	return strings.TrimSuffix(b, ".jsonl")
}

type adapter struct{ kit.Base }

// New returns the Factory Droid adapter.
func New() adapters.Adapter {
	return adapter{kit.NewBase(ID,
		"Factory sessions directory present (layout from community parsers, not run against real files)",
		"no ~/.factory/sessions directory")}
}

func (adapter) Discover(env harness.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile) *adapters.SourceRef {
		kind := "json"
		if strings.HasSuffix(f.Path, ".jsonl") {
			kind = "jsonl"
		}
		return &adapters.SourceRef{Kind: kind, SessionHint: stemOf(f.Path)}
	})
}

type state struct {
	hasLastTs bool
	lastTs    float64
	parent    string
	firstTs   float64 // 0 = unset (JS !st.firstTs)
}

var toolArgKeys = []string{"command", "file_path", "path", "pattern", "query", "url", "description"}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	fs, st := adapters.State[state](ctx)
	stamp := ctx.Stamp()
	sid := ref.SessionHint
	if sid == "" {
		p := ref.Path
		if p == "" {
			p = "unknown"
		}
		sid = stemOf(p)
	}
	isSettings := strings.HasSuffix(ref.Path, ".settings.json")
	kit.EachRecord(fs, records, func(rec adapters.Record) {
		o := jv.Of(rec.Raw).Obj()
		if !o.OK() {
			fs.Unknown++
			return
		}
		if isSettings {
			events = settings(events, fs, o, sid, stamp)
			return
		}
		events = record(events, fs, st, o, rec, sid, stamp)
	})
	return kit.FallbackMtime(events, fs, ref, ID, sid, stamp)
}

func settings(events []event.Event, fs *adapters.FileState, o jv.Map, sid string, stamp float64) []event.Event {
	tu := o.Get("tokenUsage").Obj()
	routed := ""
	if r := o.Get("effectiveFactoryRouterModel"); r.IsObj() {
		routed, _ = r.Get("modelId").NonEmpty()
	}
	var model string
	if o.Get("model").S() == "auto" {
		model = routed
	} else {
		model, _ = o.Get("model").NonEmpty()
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
	ts, ok := safe.ToMs(o.Get("timestamp"))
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
		if c, ok := o.Get("callingSessionId").NonEmpty(); ok && c != sid {
			st.parent = c
		}
		if st.firstTs == 0 {
			st.firstTs = ts
		}
		e := ev("session", "session")
		e.ParentSessionID = st.parent
		e.Ts = st.firstTs
		e.Cwd, _ = o.Get("cwd").NonEmpty()
		title, ok := o.Get("title").NonEmpty()
		if !ok {
			title, _ = o.Get("sessionTitle").NonEmpty()
		}
		if title != "" {
			e.Title = safe.Clip(title, 120)
		}
		events = append(events, e)
	case typ == "message" && msg.IsObj():
		fs.Recognized++
		m := msg.Obj()
		idk, ok := o.Get("id").NonEmpty()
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
				name, ok := bm.Get("name").NonEmpty()
				if !ok {
					return
				}
				k, ok := bm.Get("id").NonEmpty()
				if !ok {
					k = idk + ":" + strconv.Itoa(bi) + ":" + name
				}
				e := ev("tool", "tool:"+k)
				e.Tool = &event.Tool{Name: name, Summary: kit.ArgSummary(bm.Get("input"), toolArgKeys)}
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
