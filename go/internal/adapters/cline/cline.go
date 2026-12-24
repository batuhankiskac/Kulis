// Package cline: the Cline adapter and the shared VS Code task parser reused by the
// roo and kilo adapters (ParseTask, DiscoverTasks, NewTaskAdapter).
//
// Confidence: FROM DOCS (written from the cline/cline, Roo-Code and kilocode sources and a third-party parser).
// Source layout (read-only, every file one whole JSON document, kind 'json'):
//   - VS Code family globalStorage/<extension id>/tasks/<taskId>/ui_messages.json | task_metadata.json |
//     history_item.json (Roo/Kilo).
//   - Cline SDK / CLI: <CLINE_DATA_DIR | ~/.cline/data>/sessions/<id>/<id>.json (+ <id>.messages.json).
//
// Never read: secrets.json, globalState.json, settings/providers.json, api_conversation_history.json.
// ui_messages.json usage: one event per say:'api_req_started' (key <id>:<task>:req:<ts>, stable across rewrites);
// tool / command / use_mcp_server messages become tool events; completion_result becomes an 'end' event.
// Pure; never panics out.
package cline

import (
	"encoding/json"
	"strconv"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/jv"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "cline"

// parseJSON is the JS parseJson(x): JSON.parse(String(x)), nil when it throws.
func parseJSON(r jv.Raw) jv.Raw {
	var s string
	if v, ok := r.Str(); ok {
		s = v
	} else {
		s = r.JSString()
	}
	b := []byte(s)
	if !json.Valid(b) {
		return nil
	}
	return jv.Of(b)
}

var toolArgKeys = []string{"path", "command", "regex", "query", "url", "content"}

func toolSummary(text string) *event.Tool {
	var j jv.Raw
	if b := []byte(text); json.Valid(b) {
		j = jv.Of(b)
	}
	if j.IsObj() {
		m := j.Obj()
		name, ok := m.Get("tool").NonEmpty()
		if !ok {
			name = "tool"
		}
		return &event.Tool{Name: name, Summary: kit.ArgSummary(j, toolArgKeys)}
	}
	return &event.Tool{Name: "tool", Summary: safe.Clip(text, 100)}
}

type state struct {
	hasFirstSeen bool
	firstSeen    float64
}

// tsKey identifies a ui_messages ts value the way a JS Map key does (SameValueZero; objects by identity).
func tsKey(r jv.Raw, mi int) string {
	switch r.Kind() {
	case jv.Undefined:
		return "u"
	case jv.Null:
		return "null"
	case jv.Bool:
		return "b:" + string(r)
	case jv.Num:
		f, _ := r.Num()
		return "n:" + jsx.NumString(f)
	case jv.Str:
		return "s:" + r.S()
	}
	return "o:" + strconv.Itoa(mi) // every object/array is its own key
}

// ParseTask is the shared task-file parser; id is the harness id used for keys and the harness field.
func ParseTask(id string, ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	fs, st := adapters.State[state](ctx)
	// A ts-less record keeps the time this file was first seen (R92-02): the key does not move, so the time must not.
	mtime := ctx.Stamp()
	if !st.hasFirstSeen {
		st.hasFirstSeen, st.firstSeen = true, mtime
	}
	stamp := st.firstSeen
	sid := ref.SessionHint
	if sid == "" {
		sid = "unknown"
	}
	file := kit.Basename(ref.Path)
	base := func(ts float64, typ, key string) event.Event {
		return event.Event{Harness: id, SessionID: sid, Ts: ts, Type: typ, Key: id + ":" + sid + ":" + key}
	}
	kit.EachRecord(fs, records, func(rec adapters.Record) {
		o := jv.Of(rec.Raw)
		switch {
		case file == "ui_messages.json" && o.IsArr():
			fs.Recognized++
			events = uiMessages(events, o, stamp, base)
		case file == "task_metadata.json" && o.IsObj() && o.Get("model_usage").IsArr():
			fs.Recognized++
			var last jv.Map
			found := false
			o.Get("model_usage").Each(func(_ int, m jv.Raw) bool {
				if mm := m.Obj(); mm.OK() {
					if _, ok := mm.Get("model_id").NonEmpty(); ok {
						last, found = mm, true // the last match wins (reverse find)
					}
				}
				return true
			})
			if found {
				ts, ok := safe.ToMs(last.Get("ts"))
				if !ok {
					ts = stamp
				}
				e := base(ts, "model", "model:"+last.Get("ts").JSString())
				e.Model = last.Get("model_id").S()
				e.Provider, _ = last.Get("model_provider_id").NonEmpty()
				events = append(events, e)
			}
		case file == "history_item.json" && o.IsObj() && (o.Get("task").Defined() || o.Get("id").Defined()):
			fs.Recognized++
			m := o.Obj()
			ts, ok := safe.ToMs(m.Get("ts"))
			if !ok {
				ts = stamp
			}
			e := base(ts, "session", "session")
			if par, ok := m.Get("parentTaskId").NonEmpty(); ok && par != sid {
				e.ParentSessionID = par
			}
			e.Cwd, _ = m.Get("workspace").NonEmpty()
			if t, ok := m.Get("task").NonEmpty(); ok {
				e.Title = safe.Clip(t, 120)
			}
			events = append(events, e)
		case file == sid+".json" && o.IsObj() && isStrField(o, "session_id"):
			// Cline SDK session descriptor
			fs.Recognized++
			m := o.Obj()
			ts, ok := safe.ToMs(m.Get("started_at"))
			if !ok {
				ts = stamp
			}
			e := base(ts, "session", "session")
			if par, ok := m.Get("parent_session_id").NonEmpty(); ok && par != sid {
				e.ParentSessionID = par
			}
			e.Cwd, _ = m.Get("cwd").NonEmpty()
			if md := m.Get("metadata"); md.IsObj() {
				if t, ok := md.Get("title").NonEmpty(); ok {
					e.Title = safe.Clip(t, 120)
				}
			}
			events = append(events, e)
			if model, ok := m.Get("model").NonEmpty(); ok {
				me := base(ts, "model", "model")
				me.Model = model
				me.Provider, _ = m.Get("provider").NonEmpty()
				events = append(events, me)
			}
		case file == sid+".messages.json" && o.IsObj() && o.Get("messages").IsArr():
			fs.Recognized++
			events = sdkMessages(events, o.Get("messages"), stamp, base)
		default:
			fs.Unknown++
		}
	})
	return kit.FallbackMtime(events, fs, ref, id, sid, mtime)
}

func isStrField(o jv.Raw, k string) bool { _, ok := o.Get(k).NonEmpty(); return ok }

func uiMessages(events []event.Event, o jv.Raw, stamp float64, base func(float64, string, string) event.Event) []event.Event {
	t0, task, haveFirst, haveTask := stamp, "", false, false
	o.Each(func(_ int, m jv.Raw) bool {
		if !m.IsObj() {
			return true
		}
		if !haveFirst {
			if t, ok := safe.ToMs(m.Get("ts")); ok {
				t0, haveFirst = t, true
			}
		}
		if !haveTask && m.Get("type").S() == "say" && m.Get("say").S() == "text" && m.Get("text").IsStr() {
			task, haveTask = m.Get("text").S(), true
		}
		return !(haveFirst && haveTask)
	})
	se := base(t0, "session", "session")
	if haveTask {
		se.Title = safe.Clip(task, 120)
	}
	events = append(events, se)
	// Key discriminator: the first use of a ts keeps the plain key; later ones (and ts-less ones) get a
	// positional suffix. ui_messages.json is append-only, so the keys are stable.
	usedTs := map[string]int{}
	o.Each(func(mi int, raw jv.Raw) bool {
		m := raw.Obj()
		if !m.OK() {
			return true
		}
		tsRaw := m.Get("ts")
		ts, ok := safe.ToMs(tsRaw)
		if !ok {
			ts = stamp
		}
		tk := tsKey(tsRaw, mi)
		n := usedTs[tk]
		usedTs[tk] = n + 1
		var kt string
		switch {
		case tsRaw.Nullish():
			kt = "i" + strconv.Itoa(mi)
		case n != 0:
			kt = tsRaw.JSString() + "#" + strconv.Itoa(mi)
		default:
			kt = tsRaw.JSString()
		}
		say, ask := m.Get("say").S(), m.Get("ask").S()
		text, textIsStr := m.Get("text").Str()
		switch {
		case say == "api_req_started":
			j := parseJSON(m.Get("text"))
			if !j.IsObj() {
				return true
			}
			jm := j.Obj()
			e := base(ts, "usage", "req:"+kt)
			e.Tokens = &event.Tokens{In: safe.CountRaw(jm.Get("tokensIn")), Out: safe.CountRaw(jm.Get("tokensOut")), CacheRead: safe.CountRaw(jm.Get("cacheReads")), CacheWrite: safe.CountRaw(jm.Get("cacheWrites"))}
			e.ReportedCost = safe.CostRaw(jm.Get("cost"))
			events = append(events, e)
		case (say == "tool" || ask == "tool") && textIsStr:
			e := base(ts, "tool", "tool:"+kt)
			e.Tool = toolSummary(text)
			events = append(events, e)
		case ask == "command" && textIsStr:
			e := base(ts, "tool", "tool:"+kt)
			e.Tool = &event.Tool{Name: "command", Summary: safe.Clip(text, 100)}
			events = append(events, e)
		case ask == "use_mcp_server" || say == "mcp_server_request_started":
			e := base(ts, "tool", "tool:"+kt)
			e.Tool = &event.Tool{Name: "mcp", Summary: ""}
			events = append(events, e)
		case say == "completion_result" || ask == "completion_result":
			e := base(ts, "end", "end:"+kt)
			e.StopReason = "end_turn"
			events = append(events, e)
		}
		return true
	})
	return events
}

func sdkMessages(events []event.Event, msgs jv.Raw, stamp float64, base func(float64, string, string) event.Event) []event.Event {
	msgs.Each(func(i int, raw jv.Raw) bool {
		m := raw.Obj()
		if !m.OK() || m.Get("role").S() != "assistant" {
			return true
		}
		ts, ok := safe.ToMs(m.Get("ts"))
		if !ok {
			ts = stamp
		}
		if mt := m.Get("metrics").Obj(); mt.OK() {
			mi := m.Get("modelInfo")
			idk, ok := m.Get("id").NonEmpty()
			if !ok {
				idk = strconv.Itoa(i)
			}
			e := base(ts, "usage", "msg:"+idk)
			if mi.IsObj() {
				e.Model, _ = mi.Get("id").NonEmpty()
				e.Provider, _ = mi.Get("provider").NonEmpty()
			}
			e.Tokens = &event.Tokens{In: safe.CountRaw(mt.Get("inputTokens")), Out: safe.CountRaw(mt.Get("outputTokens")), CacheRead: safe.CountRaw(mt.Get("cacheReadTokens")), CacheWrite: safe.CountRaw(mt.Get("cacheWriteTokens"))}
			e.ReportedCost = safe.CostRaw(mt.Get("cost"))
			events = append(events, e)
		}
		m.Get("content").Each(func(bi int, b jv.Raw) bool {
			if !b.IsObj() || b.Get("type").S() != "tool_use" {
				return true
			}
			name, ok := b.Get("name").NonEmpty()
			if !ok {
				return true
			}
			k, ok := b.Get("id").NonEmpty()
			if !ok {
				k = strconv.Itoa(i) + ":" + strconv.Itoa(bi) + ":" + name
			}
			e := base(ts, "tool", "tool:"+k)
			e.Tool = &event.Tool{Name: name, Summary: ""}
			events = append(events, e)
			return true
		})
		return true
	})
	return events
}

// DiscoverTasks lists task-file refs for an adapter id (kind 'json', hint = task/session directory name).
func DiscoverTasks(id string, env harness.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(id, env, opts, func(f safe.WalkedFile) *adapters.SourceRef {
		return &adapters.SourceRef{Kind: "json", SessionHint: f.Rel[0]}
	})
}

type taskAdapter struct{ kit.Base }

// NewTaskAdapter builds a VS Code task-file adapter (Cline, Roo) around the shared parser; extension is the VS Code
// extension id its reasons name.
func NewTaskAdapter(id, extension string) adapters.Adapter {
	b := kit.NewBase(id, "", "")
	return taskAdapter{kit.NewBase(id,
		b.Label()+" task storage present ("+extension+"; parser written from source, not run against real files)",
		"no "+b.Label()+" task storage (VS Code globalStorage "+extension+")")}
}

// New returns the Cline adapter.
func New() adapters.Adapter { return NewTaskAdapter(ID, "saoudrizwan.claude-dev") }

func (a taskAdapter) Discover(env harness.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return DiscoverTasks(a.ID(), env, opts)
}

func (a taskAdapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	return ParseTask(a.ID(), ref, records, ctx)
}
