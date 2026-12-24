// Package amp: the Amp (Sourcegraph) CLI adapter.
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
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jv"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "amp"

type adapter struct{ kit.Base }

// New returns the Amp adapter.
func New() adapters.Adapter {
	return adapter{kit.NewBase(ID,
		"Amp threads directory present (shape from third-party adapters, never run against real data)",
		"no amp/threads directory under the XDG data dir")}
}

func (adapter) Discover(env harness.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile) *adapters.SourceRef {
		return &adapters.SourceRef{Kind: "json", SessionHint: strings.TrimSuffix(f.Rel[0], ".json")}
	})
}

type state struct {
	hasFirstSeen bool
	firstSeen    float64
}

var toolArgKeys = []string{"cmd", "command", "path", "filePath", "pattern", "query", "url", "prompt", "description"}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (events []event.Event) {
	fs, st := adapters.State[state](ctx)
	stamp := ctx.Stamp()
	sid := ref.SessionHint
	if sid == "" {
		sid = "unknown"
	}
	kit.EachRecord(fs, records, func(rec adapters.Record) {
		o := jv.Of(rec.Raw).Obj()
		if !o.OK() || !o.Get("messages").IsArr() {
			fs.Unknown++
			return
		}
		fs.Recognized++
		events = thread(events, st, o, sid, stamp)
	})
	return kit.FallbackMtime(events, fs, ref, ID, sid, stamp)
}

func thread(events []event.Event, st *state, o jv.Map, sid string, stamp float64) []event.Event {
	// No thread time: the first-seen mtime, kept in the file state so a rewrite does not re-date old usage (R68-02).
	created, ok := safe.ToMs(o.Get("created"))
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
	if t, ok := o.Get("title").NonEmpty(); ok {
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
			ts, ok = safe.ToMs(u.Get("timestamp"))
		}
		if !ok {
			if meta := m.Get("meta"); meta.IsObj() {
				ts, ok = safe.ToMs(meta.Get("sentAt"))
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
			e.Model, _ = u.Get("model").NonEmpty()
			if s := m.Get("state"); s.IsObj() {
				e.StopReason, _ = s.Get("stopReason").NonEmpty()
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
				name, ok := bm.Get("name").NonEmpty()
				if !ok {
					return true
				}
				k, ok := bm.Get("id").NonEmpty()
				if !ok {
					k = mid + ":" + strconv.Itoa(bi) + ":" + name
				}
				e := ev("tool", "tool:"+k)
				e.Tool = &event.Tool{Name: name, Summary: kit.ArgSummary(bm.Get("input"), toolArgKeys)}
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
