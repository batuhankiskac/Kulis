// Package qwen: the Qwen Code (Gemini CLI fork) adapter (pure parser, from docs).
//
// Source layout (read-only): <QWEN_RUNTIME_DIR | QWEN_HOME | ~/.qwen>/projects/<cwd slug>/chats/<sessionId>.jsonl.
// Records are tree nodes {uuid, sessionId, timestamp, type: user|assistant|tool_result|system, subtype?, cwd,
// model?, message:{role, parts[]}, usageMetadata?, systemPayload?}. Gemini token semantics: promptTokenCount
// includes cachedContentTokenCount and thoughts are billed as output.
package qwen

import (
	"math"
	"path/filepath"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/jv"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "qwen"

var types = map[string]bool{"user": true, "assistant": true, "tool_result": true, "system": true}

var argKeys = []string{"command", "file_path", "path", "absolute_path", "pattern", "query", "url", "prompt", "description"}

// textOf joins the text of the non-thought parts.
func textOf(parts jv.Raw) string {
	if !parts.IsArr() {
		return ""
	}
	var out []string
	parts.Each(func(_ int, p jv.Raw) bool {
		if !p.IsObj() {
			return true
		}
		if s, ok := p.Get("text").Str(); ok && !p.Get("thought").Truthy() {
			out = append(out, s)
		}
		return true
	})
	return strings.Join(out, " ")
}

type adapter struct{ kit.Base }

// New returns the qwen adapter.
func New() adapters.Adapter {
	return adapter{kit.NewBase(ID,
		"Qwen projects directory present (parser written from source, not run against real files)",
		"no ~/.qwen/projects directory")}
}

func (adapter) Discover(env harness.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile) *adapters.SourceRef {
		return &adapters.SourceRef{Kind: "jsonl", SessionHint: strings.TrimSuffix(filepath.Base(f.Path), ".jsonl")}
	})
}

type state struct {
	hasLastTs      bool
	lastTs         float64
	sessionEmitted bool
	cwd            string
	hasFirstTs     bool
	firstTs        float64
	model          string
	parent         string
}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	fs, st := adapters.State[state](ctx)
	stamp := ctx.Stamp()
	sid := ref.SessionHint
	if sid == "" {
		p := ref.Path
		if p == "" {
			p = "unknown"
		}
		sid = kit.BasenameExt(p, ".jsonl")
	}
	kit.EachRecord(fs, records, func(rec adapters.Record) {
		events = parseRecord(events, sid, fs, st, rec, stamp)
	})
	return kit.FallbackMtime(events, fs, ref, ID, sid, stamp)
}

func parseRecord(events []event.Event, sid string, fs *adapters.FileState, st *state, rec adapters.Record, stamp float64) []event.Event {
	r := jv.Of(rec.Raw)
	if !r.IsObj() {
		fs.Unknown++
		return events
	}
	o := r.Obj()
	typ, _ := o.Get("type").Str()
	if !types[typ] {
		fs.Unknown++
		return events
	}
	fs.Recognized++
	ts, ok := safe.ToMs(o.Get("timestamp"))
	if !ok {
		if st.hasLastTs {
			ts = st.lastTs
		} else {
			ts = stamp
		}
	}
	st.lastTs, st.hasLastTs = ts, true
	ev := func(key, typ string) event.Event {
		return event.Event{Harness: ID, SessionID: sid, Ts: ts, ParentSessionID: st.parent, Key: key, Type: typ}
	}
	idk := o.Get("uuid").S()
	if idk == "" {
		idk = "o" + jsx.NumString(float64(rec.Offset))
	}
	pre := ID + ":" + sid + ":"
	cwd := o.Get("cwd").S()
	if !st.sessionEmitted || (cwd != "" && st.cwd == "") {
		st.sessionEmitted = true
		if cwd != "" {
			st.cwd = cwd
		}
		if !st.hasFirstTs || st.firstTs == 0 {
			st.firstTs, st.hasFirstTs = ts, true
		}
		e := ev(pre+"session", "session")
		e.Ts = st.firstTs
		e.Cwd = st.cwd
		events = append(events, e)
	}
	if typ == "system" {
		pl := o.Get("systemPayload")
		if !pl.IsObj() {
			pl = nil
		}
		sub := o.Get("subtype").S()
		if t := pl.Get("customTitle").S(); sub == "custom_title" && t != "" {
			e := ev(pre+"title", "title")
			e.Title = safe.Clip(t, 120)
			events = append(events, e)
		}
		if p := pl.Get("parentSessionId").S(); sub == "parent_session" && p != "" && p != sid {
			st.parent = p
			e := ev(pre+"parent", "session")
			e.ParentSessionID = p
			if st.hasFirstTs {
				e.Ts = st.firstTs
			}
			events = append(events, e)
		}
		return events
	}
	var parts jv.Raw
	if m := o.Get("message"); m.IsObj() {
		parts = m.Get("parts")
	}
	model := o.Get("model").S()
	if typ == "assistant" {
		if u := o.Get("usageMetadata"); u.IsObj() {
			um := u.Obj()
			cached := safe.CountRaw(um.Get("cachedContentTokenCount"))
			e := ev(pre+"msg:"+idk, "usage")
			e.Model = model
			e.Tokens = &event.Tokens{
				In:        int64(math.Max(0, float64(safe.CountRaw(um.Get("promptTokenCount"))-cached))),
				Out:       safe.CountRaw(um.Get("candidatesTokenCount")) + safe.CountRaw(um.Get("thoughtsTokenCount")),
				CacheRead: cached,
			}
			events = append(events, e)
		} else if model != "" && model != st.model {
			st.model = model
			e := ev(pre+"model:"+idk, "model")
			e.Model = model
			events = append(events, e)
		}
		parts.Each(func(i int, p jv.Raw) bool {
			if !p.IsObj() {
				return true
			}
			fc := p.Get("functionCall")
			if !fc.IsObj() {
				return true
			}
			if name := fc.Get("name").S(); name != "" {
				e := ev(pre+"tool:"+idk+":"+jsx.NumString(float64(i)), "tool")
				e.Tool = &event.Tool{Name: name, Summary: kit.ArgSummary(fc.Get("args"), argKeys)}
				events = append(events, e)
			}
			return true
		})
	}
	if typ == "assistant" || typ == "user" {
		if text := safe.Clip(textOf(parts), 160); text != "" {
			e := ev(pre+typ+":"+idk, "message")
			e.Role = typ
			e.Text = text
			events = append(events, e)
		}
	}
	return events
}
