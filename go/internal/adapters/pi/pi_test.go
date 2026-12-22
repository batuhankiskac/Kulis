package pi

// Ports of the pi cases in the original JS test adapters-more and the original JS test bughunt-r25 (R27-04, R30-03, R31-02).

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/adapters/jv"
	"kulis/internal/adapters/vibe/vibetest"
	"kulis/internal/event"
	"kulis/internal/safe"
)

const now = 1768471200000.0

type m = map[string]any

func iso(d float64) string {
	return time.UnixMilli(int64(now - 60000 + d)).UTC().Format("2006-01-02T15:04:05.000Z")
}

func TestMissingHomeAndEnvRoots(t *testing.T) {
	env := adapters.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux", Now: now}
	if New().Detect(env).State != "absent" || len(New().Discover(env, adapters.DiscoverOpts{})) != 0 {
		t.Fatal("missing home must be absent")
	}
	env.Vars = map[string]string{"PI_CODING_AGENT_DIR": "/home/demo/pi-dir"}
	if r := New().Roots(env); len(r) != 1 || r[0] != filepath.Join("/home/demo/pi-dir", "sessions") {
		t.Fatalf("roots %v", r)
	}
}

func TestTranslationAndExplicitForkParent(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".pi", "agent", "sessions", "--home-demo-p--")
	sid := "22222222-2222-4222-8222-222222222222"
	parentFile := "/elsewhere/2026-01-01T00-00-00-000Z_33333333-3333-4333-8333-333333333333.jsonl"
	err := vibetest.Put(filepath.Join(dir, "2026-01-01T00-00-00-000Z_"+sid+".jsonl"), []any{
		m{"type": "session", "version": 3, "id": sid, "timestamp": iso(0), "cwd": "/home/demo/p", "parentSession": parentFile},
		m{"type": "model_change", "id": "m1", "parentId": nil, "timestamp": iso(1), "provider": "anthropic", "modelId": "claude-x"},
		m{"type": "message", "id": "a1", "parentId": "m1", "timestamp": iso(2), "message": m{"role": "assistant", "provider": "anthropic", "model": "claude-x", "stopReason": "stop",
			"content": []any{m{"type": "text", "text": "hi"}}, "usage": m{"input": 10, "output": 5, "cacheRead": 2, "cacheWrite": 1, "cost": m{"total": 0.01}}}},
		m{"type": "usage", "id": "u1", "parentId": "a1", "timestamp": iso(3), "kind": "cache_warm", "provider": "anthropic", "model": "claude-x", "usage": m{"input": 4, "output": 0, "cacheRead": 0, "cacheWrite": 0}},
		m{"type": "session_info", "id": "s1", "parentId": "u1", "timestamp": iso(4), "name": "My pi session"},
	})
	if err != nil {
		t.Fatal(err)
	}
	env := adapters.Env{Home: home, Platform: "linux", Now: now}
	if d := New().Detect(env); d.State != "ok" || !strings.Contains(d.Reason, "from docs") {
		t.Fatalf("detect %+v", d)
	}
	evs := (&vibetest.Scanner{Ad: New(), Env: env}).Scan()
	for _, e := range evs {
		if e.Harness != ID || !strings.HasPrefix(e.Key, "pi:") {
			t.Errorf("event %s/%s", e.Harness, e.Key)
		}
	}
	if got := vibetest.Sum(evs, "in"); got != 14 {
		t.Errorf("in = %d, want 14", got)
	}
	var s *event.Event
	var title, model bool
	for i, e := range evs {
		if e.Type == "session" && s == nil {
			s = &evs[i]
		}
		title = title || (e.Type == "title" && e.Title == "My pi session")
		model = model || (e.Type == "model" && e.Model == "claude-x")
	}
	if s == nil || s.SessionID != sid || s.ParentSessionID != "33333333-3333-4333-8333-333333333333" || s.InferredParent {
		t.Fatalf("session %+v", s)
	}
	if !title || !model {
		t.Errorf("title=%v model=%v", title, model)
	}
}

func parse(hint string, recs []adapters.Record) []event.Event {
	return New().Parse(adapters.SourceRef{Path: "/x/" + hint + ".jsonl", Kind: "jsonl", SessionHint: hint}, recs, &adapters.ParseCtx{FileState: &adapters.FileState{}, Now: 1})
}

func msg(id, ts string) m {
	return m{"type": "message", "id": id, "timestamp": ts, "message": m{"role": "assistant", "model": "m", "provider": "p",
		"usage": m{"input": 100, "output": 10, "cacheRead": 0, "cacheWrite": 0, "cost": m{"total": 0.01}}, "content": []any{m{"type": "text", "text": "x"}}}}
}

func head(id, ts, parent string) m {
	o := m{"type": "session", "id": id, "timestamp": ts, "cwd": "/p"}
	if parent != "" {
		o["parentSession"] = parent
	}
	return o
}

func usageOf(evs []event.Event) map[string]event.Event {
	out := map[string]event.Event{}
	for _, e := range evs {
		if e.Type == "usage" {
			out[e.Key] = e
		}
	}
	return out
}

// R27-04 / R30-03: a fork copies the parent's entries; their usage keys are shared and the copies are marked.
func TestForkCopiesShareKeys(t *testing.T) {
	eo := parse("ORIG", adaptertest.Objs(head("ORIG", "2026-01-01T00:00:00Z", ""), msg("a1", "2026-01-01T00:01:00Z"), msg("a2", "2026-01-01T00:02:00Z")))
	ef := parse("FORK", adaptertest.Objs(head("FORK", "2026-01-01T05:00:00Z", "/x/2026_ORIG.jsonl"), msg("a1", "2026-01-01T00:01:00Z"), msg("a2", "2026-01-01T00:02:00Z"), msg("b1", "2026-01-01T05:01:00Z")))
	keys := usageOf(append(append([]event.Event{}, eo...), ef...))
	if len(keys) != 3 {
		t.Fatalf("keys %v", keys)
	}
	k := func(id, iso string) string { return "pi:msg:" + id + "@" + jv.NumStr(safe.ParseDate(iso)) }
	fu := usageOf(ef)
	if e, ok := fu[k("a1", "2026-01-01T00:01:00Z")]; !ok || e.CopiedFrom != "ORIG" {
		t.Errorf("copied a1: %+v (keys %v)", e, fu)
	}
	if e, ok := fu[k("b1", "2026-01-01T05:01:00Z")]; !ok || e.CopiedFrom != "" {
		t.Errorf("own b1: %+v", e)
	}
	for _, e := range usageOf(eo) {
		if e.CopiedFrom != "" {
			t.Errorf("original marked copied: %+v", e)
		}
	}
	e2 := parse("F2", adaptertest.Objs(head("F2", "2026-01-01T09:00:00Z", "/x/2026_FORK.jsonl"), msg("a1", "2026-01-01T00:01:00Z"), msg("b1", "2026-01-01T05:01:00Z"), msg("c1", "2026-01-01T09:01:00Z")))
	all := usageOf(append(append(append([]event.Event{}, eo...), ef...), e2...))
	if len(all) != 4 {
		t.Fatalf("fork of fork keys %d", len(all))
	}
}

// R31-02: copied compaction/usage entries share the original key too.
func TestForkCompactionSharesKey(t *testing.T) {
	ent := m{"type": "compaction", "id": "c1", "timestamp": "2026-01-01T00:02:00Z", "usage": m{"input": 1000, "output": 0, "cacheRead": 0, "cacheWrite": 0, "cost": m{"total": 0.01}}}
	ko := usageOf(parse("ORIG", adaptertest.Objs(head("ORIG", "2026-01-01T00:00:00Z", ""), ent)))
	kf := usageOf(parse("FORK", adaptertest.Objs(head("FORK", "2026-01-01T05:00:00Z", "/x/2026_ORIG.jsonl"), ent)))
	if len(ko) != 1 || len(kf) != 1 {
		t.Fatalf("ko %v kf %v", ko, kf)
	}
	for k := range ko {
		if _, ok := kf[k]; !ok {
			t.Fatalf("keys differ: %v vs %v", ko, kf)
		}
	}
}

func TestGarbageNeverPanics(t *testing.T) {
	junk := adaptertest.Records(`null`, `42`, `"x"`, `[]`, `{"type":7}`, `{"type":"session","parentSession":5}`, `{"type":"session_info","name":""}`,
		`{"type":"model_change","modelId":null}`, `{"type":"compaction","usage":[]}`, `{ }`)
	for _, kind := range []string{"jsonl", "json", "mtime"} {
		ref := adapters.SourceRef{AdapterID: ID, Path: "/tmp/x/y.jsonl", Kind: kind, SessionHint: "h"}
		New().Parse(ref, junk, &adapters.ParseCtx{Now: now, MtimeMs: now, FileState: &adapters.FileState{}})
		New().Parse(ref, nil, nil)
	}
}
