// Package amp ports src/adapters/amp.js: the Amp (Sourcegraph) CLI adapter.
//
// Confidence: FROM DOCS (Amp is closed source; shape taken from third-party adapters, never run against real
// data). Threads are also synced to the cloud, so the local directory may be incomplete.
// Source layout (read-only): <XDG_DATA_HOME | ~/.local/share>/amp/threads/T-<uuid>.json, one JSON document per
// thread, rewritten on every save (kind 'json'). Never read: secrets.json, session.json.
//
// Invariants: every message key derives from messageId, so a rewritten thread replays idempotently; no
// parent/child schema is known, so no parent links are emitted. Pure; never panics out.
package amp

import (
	"strconv"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "amp"

func str(r jv.Raw) (string, bool) {
	s, ok := r.Str()
	return s, ok && s != ""
}

type adapter struct{}

// New returns the Amp adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string                      { return ID }
func (adapter) Label() string                   { return "Amp" }
func (adapter) Color() string                   { return "#f472b6" }
func (adapter) Confidence() string              { return "from docs" }
func (adapter) Roots(env adapters.Env) []string { return safe.AdapterRoots(ID, env) }

func (adapter) Detect(env adapters.Env) adapters.Detect {
	return kit.DetectRoots(ID, env, kit.DetectOpts{
		Present:    "Amp threads directory present (shape from third-party adapters, never run against real data)",
		Absent:     "no amp/threads directory under the XDG data dir",
		Confidence: "from docs",
	})
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile, _ string) *adapters.SourceRef {
		return &adapters.SourceRef{Kind: "json", SessionHint: strings.TrimSuffix(f.Rel[0], ".json")}
	}, 0)
}

type state struct {
	hasFirstSeen bool
	firstSeen    float64
}

var toolArgKeys = []string{"cmd", "command", "path", "filePath", "pattern", "query", "url", "prompt", "description"}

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
		sid = "unknown"
	}
	func() {
		defer func() {
			if recover() != nil {
				fs.Unknown++
			}
		}()
		for _, rec := range records {
			o := jv.Of(rec.Raw).Obj()
			if !o.OK() || !o.Get("messages").IsArr() {
				fs.Unknown++
				continue
			}
			fs.Recognized++
			events = thread(events, st, o, sid, stamp)
		}
	}()
	if fs.Recognized == 0 || ref.Kind == "mtime" {
		events = append(events, kit.MtimeEvent(ID, sid, stamp))
	}
	return events
}

func thread(events []event.Event, st *state, o jv.Map, sid string, stamp float64) []event.Event {
	// No thread time: the first-seen mtime, kept in the file state so a rewrite does not re-date old usage (R68-02).
	created, ok := kit.ToMs(o.Get("created"))
	if !ok {
		if !st.hasFirstSeen {
			st.hasFirstSeen, st.firstSeen = true, stamp
		}
		created = st.firstSeen
	}
	cwd := ""
	if env := o.Get("env"); env.IsObj() {
		if ini := env.Get("initial"); ini.IsObj() {
			if trees := ini.Get("trees"); trees.IsArr() {
				trees.Each(func(_ int, t jv.Raw) bool {
					if t.IsObj() {
						if u, ok := t.Get("uri").Str(); ok {
							cwd, _ = kit.URIToPath(u)
						}
					}
					return false
				})
			}
		}
	}
	events = append(events, event.Event{Harness: ID, SessionID: sid, Ts: created, Key: ID + ":" + sid + ":session", Type: "session", Cwd: cwd})
	if t, ok := str(o.Get("title")); ok {
		events = append(events, event.Event{Harness: ID, SessionID: sid, Ts: created, Key: ID + ":" + sid + ":title", Type: "title", Title: safe.Clip(t, 120)})
	}
	o.Get("messages").Each(func(i int, raw jv.Raw) bool {
		m := raw.Obj()
		if !m.OK() {
			return true
		}
		mid := strconv.Itoa(i)
		if v := m.Get("messageId"); !v.Nullish() {
			mid = v.JSString()
		}
		u := m.Get("usage").Obj()
		ts, ok := 0.0, false
		if u.OK() {
			ts, ok = kit.ToMs(u.Get("timestamp"))
		}
		if !ok {
			if meta := m.Get("meta"); meta.IsObj() {
				ts, ok = kit.ToMs(meta.Get("sentAt"))
			}
		}
		if !ok {
			ts = created
		}
		ev := func(typ, key string) event.Event {
			return event.Event{Harness: ID, SessionID: sid, Ts: ts, Type: typ, Key: ID + ":" + sid + ":" + key}
		}
		role := m.Get("role").S()
		if role == "assistant" && u.OK() {
			e := ev("usage", "msg:"+mid)
			e.Model, _ = str(u.Get("model"))
			if s := m.Get("state"); s.IsObj() {
				e.StopReason, _ = str(s.Get("stopReason"))
			}
			e.Tokens = &event.Tokens{In: safe.CountRaw(u.Get("inputTokens")), Out: safe.CountRaw(u.Get("outputTokens")), CacheRead: safe.CountRaw(u.Get("cacheReadInputTokens")), CacheWrite: safe.CountRaw(u.Get("cacheCreationInputTokens"))}
			events = append(events, e)
		}
		var sb strings.Builder
		m.Get("content").Each(func(bi int, b jv.Raw) bool {
			bm := b.Obj()
			if !bm.OK() {
				return true
			}
			switch bm.Get("type").S() {
			case "text":
				if t, ok := bm.Get("text").Str(); ok {
					sb.WriteString(" ")
					sb.WriteString(t)
				}
			case "tool_use":
				name, ok := str(bm.Get("name"))
				if !ok {
					return true
				}
				sum := ""
				if in := bm.Get("input"); in.IsObj() {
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
					k = mid + ":" + strconv.Itoa(bi) + ":" + name
				}
				e := ev("tool", "tool:"+k)
				e.Tool = &event.Tool{Name: name, Summary: safe.Clip(sum, 100)}
				events = append(events, e)
			}
			return true
		})
		text := safe.Clip(sb.String(), 160)
		if text != "" && (role == "user" || role == "assistant") {
			e := ev("message", role+":"+mid)
			e.Role, e.Text = role, text
			events = append(events, e)
		}
		return true
	})
	return events
}
