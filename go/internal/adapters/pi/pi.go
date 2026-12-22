// Package pi ports src/adapters/pi.js: the pi coding agent adapter (from docs). omp is a fork of pi and shares
// the JSONL tree format, so this adapter translates pi records into omp's shape and runs omp's parser.
//
// Source layout (read-only): <PI_CODING_AGENT_SESSION_DIR | PI_CODING_AGENT_DIR/sessions | ~/.pi/agent/sessions>
// /--<cwd slug>--/<ISO timestamp>_<session uuid>.jsonl
//
// Translation: model_change.modelId -> model; usage entries and compaction / branch_summary entries with a usage
// object -> omp model_usage; session_info {name} -> a title; header.parentSession (a file path) -> that file's
// session id, as an EXPLICIT parent link. Usage keys name the entry (id + time), not the file, so a fork's verbatim
// copy of its parent's entries counts once; entries older than the fork header are marked copiedFrom the parent.
package pi

import (
	"encoding/json"
	"math"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/jv"
	"kulis/internal/adapters/omp"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "pi"

var inner = omp.New()

func idOf(name string) string {
	b := strings.TrimSuffix(name, ".jsonl")
	if i := strings.Index(b, "_"); i >= 0 {
		return b[i+1:]
	}
	return b
}

// baseName is Node's path.basename on the host (kit.Basename).
func baseName(p string) string { return kit.Basename(p) }

// withField is {...o, key: value} for an object record: JSON's last duplicate wins, so the member is appended.
func withField(o jv.Raw, key string, value []byte) []byte {
	k, _ := json.Marshal(key)
	member := append(append(append([]byte{}, k...), ':'), value...)
	body := strings.TrimSpace(string(o[1 : len(o)-1]))
	out := make([]byte, 0, len(o)+len(member)+2)
	out = append(out, '{')
	if body != "" {
		out = append(out, o[1:len(o)-1]...)
		out = append(out, ',')
	}
	out = append(out, member...)
	return append(out, '}')
}

func jstr(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}

// translate maps one pi record to the omp shape (nil = unchanged).
func translate(r jv.Raw) []byte {
	if !r.IsObj() {
		return nil
	}
	o := r.Obj()
	switch o.Get("type").S() {
	case "session":
		if s, ok := o.Get("parentSession").Str(); ok {
			return withField(r, "parentSession", jstr(idOf(baseName(s))))
		}
	case "model_change":
		if m := o.Get("modelId"); !m.Nullish() {
			return withField(r, "model", m)
		}
	case "usage":
		if o.Get("usage").IsObj() {
			return withField(r, "type", jstr("model_usage"))
		}
	case "compaction", "branch_summary":
		if o.Get("usage").IsObj() {
			typ := o.Get("type")
			return withField(withField(r, "type", jstr("model_usage")), "purpose", typ)
		}
	case "session_info":
		if s, ok := o.Get("name").Str(); ok && s != "" {
			out := []byte(`{"type":"title_change"`)
			if id := o.Get("id"); id.Defined() {
				out = append(append(out, `,"id":`...), id...)
			}
			if ts := o.Get("timestamp"); ts.Defined() {
				out = append(append(out, `,"timestamp":`...), ts...)
			}
			out = append(append(out, `,"title":`...), jstr(s)...)
			return append(out, '}')
		}
	}
	return nil
}

type adapter struct{}

// New returns the pi adapter.
func New() adapters.Adapter { return adapter{} }

func (adapter) ID() string         { return ID }
func (adapter) Label() string      { return "pi" }
func (adapter) Color() string      { return "#6ee7b7" }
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
		Present:    "pi sessions directory present (parser written from docs, shared with omp)",
		Absent:     "no pi sessions directory (~/.pi/agent/sessions)",
		Confidence: "from docs",
	})
}

func (adapter) Discover(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile, _ string) *adapters.SourceRef {
		return &adapters.SourceRef{Kind: "jsonl", SessionHint: idOf(f.Rel[len(f.Rel)-1])}
	}, 0)
}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (out []event.Event) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	mapped := make([]adapters.Record, len(records))
	parent := ""
	forkTs := math.NaN()
	headSeen := false
	if ctx != nil && ctx.FileState != nil && ctx.FileState.Fork != nil { // header read in an earlier batch
		parent, forkTs, headSeen = ctx.FileState.Fork.Parent, ctx.FileState.Fork.Ts, true
	}
	for i, rec := range records {
		mapped[i] = rec
		if t := translate(jv.Of(rec.Raw)); t != nil {
			mapped[i].Raw = t
		}
		if headSeen {
			continue
		}
		o := jv.Of(mapped[i].Raw)
		if o.IsObj() && o.Get("type").S() == "session" {
			headSeen = true
			if s := o.Get("parentSession").S(); s != "" {
				parent = jsx.Head(s, 200)
				if ts, ok := o.Get("timestamp").Str(); ok {
					forkTs = safe.ParseDate(ts)
				}
				if ctx != nil && ctx.FileState != nil {
					ctx.FileState.Fork = &adapters.ForkHead{Parent: parent, Ts: forkTs}
				}
			}
		}
	}
	events := inner.Parse(ref, mapped, ctx)
	for i := range events {
		e := &events[i]
		e.Harness = ID
		if strings.HasPrefix(e.Key, "omp:") {
			e.Key = ID + ":" + e.Key[len("omp:"):]
		}
		e.InferredParent = false // pi's parentSession link is explicit
		if e.Type == "usage" && !math.IsNaN(e.Ts) && !math.IsInf(e.Ts, 0) {
			// Every usage kind (messages, compaction / branch_summary / usage entries), not only messages.
			own := ID + ":" + e.SessionID + ":"
			if strings.HasPrefix(e.Key, own) {
				e.Key = ID + ":" + e.Key[len(own):] + "@" + jv.NumStr(e.Ts)
			}
			if !math.IsNaN(forkTs) && e.Ts < forkTs && e.SessionID != parent {
				e.CopiedFrom = parent
			}
		}
	}
	return events
}
