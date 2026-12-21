// Package copilot ports src/adapters/copilot.js: the GitHub Copilot CLI adapter (pure parser, from docs).
//
// Source layout (read-only): <COPILOT_HOME | ~/.copilot>/session-state/<session id>/events.jsonl.
// Lines {id, type, timestamp, data}. Live sessions only expose assistant.message.outputTokens; exact per-model
// totals arrive in session.shutdown.modelMetrics, where output = total - already streamed (no double counting).
package copilot

import (
	"math"
	"sort"
	"strconv"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "copilot"

var argKeys = []string{"command", "path", "file_path", "pattern", "query", "url", "prompt", "description"}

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

// str is kit.js str(): a non-empty string or "".
func str(r jv.Raw) string { return r.S() }

type adapter struct{}

// New returns the copilot adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "Copilot CLI" }
func (adapter) Color() string      { return "#8b949e" }
func (adapter) Confidence() string { return "from docs" }

func (adapter) Roots(env adapters.Env) []string {
	r := safe.AdapterRoots(ID, env)
	if r == nil {
		return []string{}
	}
	return r
}

func (adapter) Detect(env adapters.Env) adapters.Detect {
	return kit.DetectRoots(ID, env, kit.DetectOpts{
		Present:    "Copilot session-state directory present (schema from docs, never run against real data)",
		Absent:     "no ~/.copilot/session-state directory",
		Confidence: "from docs",
	})
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile, _ string) *adapters.SourceRef {
		return &adapters.SourceRef{Kind: "jsonl", SessionHint: f.Rel[0]}
	}, 0)
}

// outModels is the JS st.outByModel object: streamed output per model, in insertion order.
type outModels struct {
	keys []string
	m    map[string]float64
}

func (o *outModels) add(k string, v float64) {
	if o.m == nil {
		o.m = map[string]float64{}
	}
	if _, ok := o.m[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.m[k] += v
}

type state struct {
	hasLastTs bool
	lastTs    float64
	model     string
	out       outModels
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

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	if ctx == nil {
		ctx = &adapters.ParseCtx{}
	}
	fs, st := stateOf(ctx)
	stamp := stampOf(ctx)
	sid := ref.SessionHint
	if sid == "" {
		sid = "unknown"
	}
	func() {
		defer func() {
			if recover() != nil {
				fs.Unknown++
			}
		}()
		for _, rec := range records {
			events = parseRecord(events, sid, fs, st, rec, stamp)
		}
	}()
	if fs.Recognized == 0 || ref.Kind == "mtime" {
		events = append(events, kit.MtimeEvent(ID, sid, stamp))
	}
	return events
}

func parseRecord(events []event.Event, sid string, fs *adapters.FileState, st *state, rec adapters.Record, stamp float64) []event.Event {
	r := jv.Of(rec.Raw)
	if !r.IsObj() {
		fs.Unknown++
		return events
	}
	o := r.Obj()
	typ, ok := o.Get("type").Str()
	dr := o.Get("data")
	if !ok || (dr.Truthy() && !dr.IsObj()) {
		fs.Unknown++
		return events
	}
	var d jv.Map // o.data || {}
	if dr.Truthy() {
		d = dr.Obj()
	}
	ts, ok := safe.ToMs(o.Get("timestamp"))
	if !ok {
		if st.hasLastTs {
			ts = st.lastTs
		} else {
			ts = stamp
		}
	}
	st.lastTs, st.hasLastTs = ts, true
	idk := str(o.Get("id"))
	if idk == "" {
		idk = "o" + jv.NumStr(float64(rec.Offset))
	}
	fs.Recognized++
	pre := ID + ":" + sid + ":"
	ev := func(key, typ string) event.Event {
		return event.Event{Harness: ID, SessionID: sid, Ts: ts, Key: key, Type: typ}
	}
	switch typ {
	case "session.start":
		cwd := ""
		if c := d.Get("context"); c.IsObj() {
			cwd = str(c.Get("cwd"))
		}
		if s := str(d.Get("selectedModel")); s != "" {
			st.model = s
		}
		e := ev(pre+"session", "session")
		e.Cwd = cwd
		events = append(events, e)
		if st.model != "" {
			e := ev(pre+"model:start", "model")
			e.Model = st.model
			events = append(events, e)
		}
	case "session.model_change":
		if s := str(d.Get("newModel")); s != "" {
			st.model = s
			e := ev(pre+"model:"+idk, "model")
			e.Model = s
			events = append(events, e)
		}
	case "user.message":
		if text := safe.Clip(d.Get("content").S(), 160); text != "" {
			e := ev(pre+"user:"+idk, "message")
			e.Role = "user"
			e.Text = text
			events = append(events, e)
		}
	case "assistant.message":
		mid := str(d.Get("messageId"))
		if mid == "" {
			mid = idk
		}
		if out := safe.CountRaw(d.Get("outputTokens")); out != 0 {
			m := st.model
			if m == "" {
				m = "unknown"
			}
			e := ev(pre+"msg:"+mid, "usage")
			e.Model = st.model
			e.Tokens = &event.Tokens{Out: out}
			events = append(events, e)
			st.out.add(m, float64(out))
		}
		if text := safe.Clip(d.Get("content").S(), 160); text != "" {
			e := ev(pre+"assistant:"+mid, "message")
			e.Role = "assistant"
			e.Text = text
			events = append(events, e)
		}
	case "tool.execution_start":
		if name := str(d.Get("toolName")); name != "" {
			id := str(d.Get("toolCallId"))
			if id == "" {
				id = idk
			}
			e := ev(pre+"tool:"+id, "tool")
			e.Tool = &event.Tool{Name: name, Summary: argSummary(d.Get("arguments"))}
			events = append(events, e)
		}
	case "subagent.started":
		id := str(d.Get("toolCallId"))
		if id == "" {
			id = idk
		}
		an := str(d.Get("agentName"))
		if an == "" {
			an = "agent"
		}
		e := ev(pre+"tool:sub:"+id, "tool")
		e.Tool = &event.Tool{Name: "subagent:" + an, Summary: safe.ClipRaw(d.Get("agentDescription"), 100)}
		events = append(events, e)
	case "session.shutdown":
		mmRaw := d.Get("modelMetrics")
		if !mmRaw.IsObj() {
			mmRaw = nil
		}
		entries := objectEntries(mmRaw)
		has := map[string]bool{}
		for _, en := range entries {
			has[en.key] = true
		}
		unmatched := 0.0
		for _, k := range st.out.keys {
			if !has[k] {
				unmatched += st.out.m[k]
			}
		}
		for _, en := range entries {
			v := en.val
			if !v.IsObj() || !v.Get("usage").IsObj() {
				continue
			}
			u := v.Get("usage").Obj()
			cr := float64(safe.CountRaw(u.Get("cacheReadTokens")))
			cw := float64(safe.CountRaw(u.Get("cacheWriteTokens")))
			outTotal := float64(safe.CountRaw(u.Get("outputTokens")))
			streamed := st.out.m[en.key]
			if streamed == 0 && unmatched > 0 {
				streamed = math.Min(unmatched, outTotal)
				unmatched -= streamed
			}
			e := ev(pre+"shutdown:"+idk+":"+en.key, "usage")
			e.Model = en.key
			e.Tokens = &event.Tokens{
				In:         int64(math.Max(0, float64(safe.CountRaw(u.Get("inputTokens")))-cr-cw)),
				Out:        int64(math.Max(0, outTotal-streamed)),
				CacheRead:  int64(cr),
				CacheWrite: int64(cw),
			}
			events = append(events, e)
		}
		st.out = outModels{} // a resumed session starts a new accounting window
		e := ev(pre+"end:"+idk, "end")
		e.StopReason = "end_turn"
		events = append(events, e)
	}
	return events
}

type entry struct {
	key string
	val jv.Raw
}

// arrayIndex reports whether k is a canonical array index (JS integer-like property key).
func arrayIndex(k string) (uint64, bool) {
	if k == "" || (len(k) > 1 && k[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	if err != nil || n >= 4294967295 {
		return 0, false
	}
	return n, true
}

// objectEntries is Object.entries(JSON.parse(r)): duplicate keys keep their first position with the last
// value, and integer-like keys come first in ascending order.
func objectEntries(r jv.Raw) []entry {
	var out []entry
	pos := map[string]int{}
	r.Fields(func(k string, v jv.Raw) bool {
		if i, ok := pos[k]; ok {
			out[i].val = v
			return true
		}
		pos[k] = len(out)
		out = append(out, entry{k, v})
		return true
	})
	sort.SliceStable(out, func(i, j int) bool {
		a, aok := arrayIndex(out[i].key)
		b, bok := arrayIndex(out[j].key)
		if aok && bok {
			return a < b
		}
		return aok && !bok
	})
	return out
}
