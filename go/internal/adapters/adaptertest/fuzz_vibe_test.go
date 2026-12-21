package adaptertest_test

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/adapters/agy"
	"kulis/internal/adapters/copilot"
	"kulis/internal/adapters/gemini"
	"kulis/internal/adapters/pi"
	"kulis/internal/adapters/qwen"
	"kulis/internal/adapters/vibe"
)

// Extra leaves for the vibe/agy/pi/qwen/gemini/copilot record shapes.
var vibeLeaves = append(append([]any{}, leaves...), "gemini", "info", "system", "projection_delta", "set_envelope", "append_entry",
	"effect", "message", "idle", "completed", "failed", "file_system.bash", "self.", "session.start", "session.shutdown",
	"assistant.message", "user.message", "tool.execution_start", "subagent.started", "session.model_change", "custom_title",
	"parent_session", "model_change", "session_info", "compaction", "branch_summary", "usage", "constructor", "123",
	map[string]any{"inputTokens": 10, "outputTokens": 3, "cachedInputTokens": 4}, map[string]any{"input": 5, "output": 2, "cached": 1},
	map[string]any{"prompt_tokens": 9, "cached_tokens": 4, "completion_tokens": 1}, map[string]any{"usage": map[string]any{"inputTokens": 7, "outputTokens": 9}},
	[]any{map[string]any{"function": map[string]any{"name": "bash", "arguments": "{\"command\":\"ls\"}"}}, map[string]any{"name": "x", "arguments": 0}},
	[]any{map[string]any{"text": "hello", "thought": true}, map[string]any{"functionCall": map[string]any{"name": "run", "args": map[string]any{"path": "/a"}}}},
	"/x/2026-01-01T00-00-00-000Z_parent.jsonl", "{\"path\":\"a.py\"}", "{bad json")

func mutateV(r *rand.Rand, v any) any {
	saved := leaves
	leaves = vibeLeaves
	defer func() { leaves = saved }()
	return mutate(r, v, 0)
}

func runVibeNode(in any) (map[string]json.RawMessage, error) {
	b, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command("node", filepath.Join(filepath.Dir(adaptertest.ScriptPath()), "run_vibe.mjs"))
	cmd.Stdin = bytes.NewReader(b)
	var out, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("node: %v: %s", err, stderr.String())
	}
	var res map[string]json.RawMessage
	return res, json.Unmarshal(out.Bytes(), &res)
}

func fuzzSetup(t *testing.T) (*rand.Rand, int) {
	if os.Getenv("KULIS_NODE_DIFF") == "" {
		t.Skip("set KULIS_NODE_DIFF=1 to fuzz against the Node adapters")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not found")
	}
	n := 40
	if s := os.Getenv("KULIS_FUZZ_N"); s != "" {
		n, _ = strconv.Atoi(s)
	}
	seed := int64(7)
	if s := os.Getenv("KULIS_FUZZ_SEED"); s != "" {
		seed, _ = strconv.ParseInt(s, 10, 64)
	}
	return rand.New(rand.NewSource(seed)), n
}

// TestNodeFuzzDiffVibeGroup mutates the golden cases' records at random and compares the Go adapters with the JS
// ones. Opt-in (needs node): KULIS_NODE_DIFF=1 [KULIS_FUZZ_N=40 mutations per golden case] go test -run VibeGroup.
func TestNodeFuzzDiffVibeGroup(t *testing.T) {
	r, n := fuzzSetup(t)
	g := loadVibeGolden(t)
	var cases []vibeCase
	for _, gc := range g.Cases {
		var lines []adaptertest.Line
		for _, b := range gc.Batches {
			lines = append(lines, b.Lines...)
		}
		for i := 0; i < n; i++ {
			ls := []adaptertest.Line{}
			off := int64(0)
			for _, l := range lines {
				var v any
				if err := json.Unmarshal([]byte(l.Line), &v); err != nil {
					continue
				}
				for m := r.Intn(5); m > 0; m-- {
					v = mutateV(r, v)
				}
				b, _ := json.Marshal(v)
				s := strings.ReplaceAll(string(b), "1e+300", "1e999")
				ls = append(ls, adaptertest.Line{Line: s, Offset: off})
				off += int64(len(s)) + 1
			}
			c := vibeCase{Ref: gc.Ref}
			c.Name = fmt.Sprintf("%s#%d", gc.Adapter, len(cases))
			c.Adapter = gc.Adapter
			ctx := adaptertest.Ctx{Now: 1.77e12, MtimeMs: 1.769e12}
			split := r.Intn(len(ls) + 1)
			c.Batches = []adaptertest.Batch{{Ctx: ctx, Lines: ls[:split]}, {Ctx: adaptertest.Ctx{Now: 1.7701e12, MtimeMs: 1.7695e12}, Lines: ls[split:]}}
			cases = append(cases, c)
		}
	}
	type nodeCase struct {
		Adapter string              `json:"adapter"`
		Ref     vibeRef             `json:"ref"`
		Batches []adaptertest.Batch `json:"batches"`
	}
	in := make([]nodeCase, len(cases))
	for i, c := range cases {
		in[i] = nodeCase{c.Adapter, c.Ref, c.Batches}
	}
	res, err := runVibeNode(map[string]any{"cases": in})
	if err != nil {
		t.Fatal(err)
	}
	var want []adaptertest.Result
	if err := json.Unmarshal(res["cases"], &want); err != nil {
		t.Fatal(err)
	}
	bad := map[string]int{}
	shown := 0
	for i, c := range cases {
		got := runVibeCase(vibeGroup[c.Adapter], c)
		if d := adaptertest.Diff(want[i], got); d != "" {
			bad[c.Adapter]++
			if shown++; shown <= 6 {
				b, _ := json.Marshal(c.Batches)
				t.Errorf("%s (%+v):\n%s\ninput: %.2000s", c.Name, c.Ref, d, b)
			}
		}
	}
	t.Logf("%d fuzz cases, differing per adapter: %v", len(cases), bad)
}

// protobuf builders (wire format) for the agy fuzz.
func pvar(n uint64) []byte {
	var o []byte
	for {
		b := byte(n & 127)
		n >>= 7
		if n != 0 {
			o = append(o, b|128)
			continue
		}
		return append(o, b)
	}
}
func pfv(f int, n uint64) []byte { return append(pvar(uint64(f<<3)), pvar(n)...) }
func pfb(f int, b []byte) []byte {
	return append(append(pvar(uint64(f<<3|2)), pvar(uint64(len(b)))...), b...)
}
func pcat(bs ...[]byte) []byte { return bytes.Join(bs, nil) }

func pts(ms int64) []byte { return pcat(pfv(1, uint64(ms/1000)), pfv(2, uint64(ms%1000)*1e6)) }

func blobMutate(r *rand.Rand, b []byte) []byte {
	b = append([]byte{}, b...)
	for m := r.Intn(4); m > 0 && len(b) > 0; m-- {
		switch r.Intn(4) {
		case 0:
			b[r.Intn(len(b))] = byte(r.Intn(256))
		case 1:
			b = b[:r.Intn(len(b))]
		case 2:
			i := r.Intn(len(b) + 1)
			b = append(b[:i], append([]byte{byte(r.Intn(256))}, b[i:]...)...)
		case 3:
			b[r.Intn(len(b))] ^= 0x80
		}
	}
	return b
}

// TestNodeFuzzDiffAgyRead builds conversation databases with valid and corrupted protobuf blobs and compares the
// Go sqlite reader with the JS one. Opt-in like the parse fuzz.
func TestNodeFuzzDiffAgyRead(t *testing.T) {
	r, n := fuzzSetup(t)
	n *= 5
	dir := t.TempDir()
	type nodeRead struct {
		DB     string `json:"db"`
		Path   string `json:"path"`
		Cursor any    `json:"cursor"`
	}
	cursors := []any{nil, map[string]any{}, map[string]any{"step": -1, "n": 0}, map[string]any{"step": 1, "n": 1},
		map[string]any{"step": 0, "n": 0, "parent": nil}, map[string]any{"step": 2, "n": 1, "parent": "x-parent"}, map[string]any{"step": "1", "n": "z"}}
	var reads []nodeRead
	base := int64(1768471200000)
	models := []string{"model-a", "gemini-x", "", "m\xffbad\xe2\x82", "ü-model"}
	for i := 0; i < n; i++ {
		cid := fmt.Sprintf("%08d-6666-4666-8666-666666666666", i)
		p := filepath.Join(dir, cid+".db")
		db, err := sql.Open("sqlite", p)
		if err != nil {
			t.Fatal(err)
		}
		mustExec := func(q string, args ...any) {
			if _, err := db.Exec(q, args...); err != nil {
				t.Fatal(err)
			}
		}
		mustExec(`CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob, PRIMARY KEY (idx))`)
		mustExec(`CREATE TABLE gen_metadata (idx integer, data blob, PRIMARY KEY (idx))`)
		steps := 1 + r.Intn(6)
		for s := 0; s < steps; s++ {
			typ := []int{15, 15, 14, 132}[r.Intn(4)]
			status := []int{3, 3, 3, 0}[r.Intn(4)]
			ms := base + int64(s)*10000 + int64(r.Intn(999))
			u := pcat(pfv(1, 1533), pfv(2, uint64(r.Intn(5000))), pfv(3, uint64(r.Intn(500))), pfv(4, uint64(r.Intn(3))), pfv(5, uint64(r.Intn(9000))), pfv(6, 24))
			md := pcat(pfb(1, pts(ms)), pfb(8, pts(ms+2000)), pfb(9, u))
			if r.Intn(3) == 0 {
				md = blobMutate(r, md)
			}
			var mdv any = md
			if r.Intn(8) == 0 {
				mdv = nil
			}
			mustExec(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?,?,?,?)`, s, typ, status, mdv)
		}
		for k := 0; k < steps; k++ {
			root := []string{"77777777-7777-4777-8777-777777777777", cid, "", "\xff"}[r.Intn(4)]
			g := pfb(1, pcat(pfv(3, 1533), pfb(19, []byte(models[r.Intn(len(models))])), pfb(20, pcat(pfb(1, []byte("root_cascade_id")), pfb(2, []byte(root))))))
			if r.Intn(3) == 0 {
				g = blobMutate(r, g)
			}
			mustExec(`INSERT INTO gen_metadata (idx, data) VALUES (?,?)`, k, g)
		}
		db.Close()
		reads = append(reads, nodeRead{DB: p, Path: p, Cursor: cursors[r.Intn(len(cursors))]})
	}
	res, err := runVibeNode(map[string]any{"reads": reads})
	if err != nil {
		t.Fatal(err)
	}
	var want []map[string]any
	if err := json.Unmarshal(res["reads"], &want); err != nil {
		t.Fatal(err)
	}
	sq := agy.New().(adapters.SQLite)
	bad := 0
	for i, rd := range reads {
		db, err := sql.Open("sqlite", "file:"+rd.DB+"?mode=ro")
		if err != nil {
			t.Fatal(err)
		}
		cur := adaptertest.Canon(rd.Cursor)
		evs, next, err := sq.SQLiteRead(db, cur, rd.Path, 0)
		db.Close()
		if err != nil {
			t.Fatalf("read %d: %v", i, err)
		}
		got := map[string]any{"events": adaptertest.Views(evs), "cursor": next}
		if w, g := adaptertest.Canon(want[i]), adaptertest.Canon(got); !reflect.DeepEqual(w, g) {
			bad++
			if bad <= 4 {
				wj, _ := json.Marshal(w)
				gj, _ := json.Marshal(g)
				t.Errorf("read %d (cursor %v):\n  want %s\n  got  %s", i, rd.Cursor, wj, gj)
			}
		}
	}
	t.Logf("%d agy reads, %d differ", len(reads), bad)
}

// TestNodeDiscoverDiffVibeGroup builds one synthetic home with files for every adapter of the group (plus files
// they must ignore) and compares discover(), detect(), roots() and agy's sqlite paths with the JS adapters.
// Opt-in like the fuzz tests.
func TestNodeDiscoverDiffVibeGroup(t *testing.T) {
	fuzzSetup(t)
	home := t.TempDir()
	files := []string{
		".vibe/logs/session/session_20260115_100000_abcdef12/messages.jsonl",
		".vibe/logs/session/session_20260115_100000_abcdef12/meta.json",
		".vibe/logs/session/session_20260115_100000_abcdef12/other.json",
		".vibe/logs/session/odd-dir/messages.jsonl",
		".vibe/logs/session/active/lock.json",
		".vibe/logs/session/x/.hidden.jsonl",
		".vibe/logs/session/x/s.lock.json",
		".vibe/logs/session/plugins/p/plugin.json",
		".vibe/logs/session/unified/sid-1/listing-summary.json",
		".vibe/logs/session/unified/sid-1/meta.json",
		".vibe/logs/session/unified/sid-1/journal/0001.jsonl",
		".vibe/logs/session/unified/sid-1/chunks/a.json",
		".vibe/logs/session/unified/sid-1/owner.json",
		".vibe/logs/session/top.jsonl",
		".gemini/antigravity/conversations/66666666-6666-4666-8666-666666666666.db",
		".gemini/antigravity/conversations/66666666-6666-4666-8666-666666666666.db-wal",
		".gemini/antigravity/conversations/77777777-7777-4777-8777-777777777777.db-wal",
		".gemini/antigravity/conversations/not-a-uuid.db",
		".gemini/antigravity/brain/88888888-8888-4888-8888-888888888888/task.md",
		".gemini/antigravity/brain/99999999-9999-4999-8999-999999999999-extra/x.md",
		".gemini/antigravity/brain/notes/x.md",
		".pi/agent/sessions/--home-demo-p--/2026-01-01T00-00-00-000Z_aaaa.jsonl",
		".pi/agent/sessions/--home-demo-p--/deep/x.jsonl",
		".qwen/projects/-home-demo-q/chats/q1.jsonl",
		".qwen/projects/-home-demo-q/chats/archive/q2.jsonl",
		".qwen/projects/-home-demo-q/chats/q1.runtime.json",
		".gemini/tmp/proj/chats/session-2026-01-15T10-00-abcd1234.jsonl",
		".gemini/tmp/proj/chats/session-2026-01-14T09-00-12-eeee5555.json",
		".gemini/tmp/proj/chats/abcd1234-parent/sub-0001.jsonl",
		".gemini/tmp/proj/logs.json",
		".copilot/session-state/s-1/events.jsonl",
		".copilot/session-state/s-1/other.jsonl",
		".copilot/config.json",
	}
	for i, f := range files {
		p := filepath.Join(home, filepath.FromSlash(f))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := time.UnixMilli(1768471200000 + int64(i)*1000)
		_ = os.Chtimes(p, mt, mt)
	}
	type disc struct {
		Adapter string         `json:"adapter"`
		Env     map[string]any `json:"env"`
		Opts    map[string]any `json:"opts"`
	}
	ids := []string{vibe.ID, agy.ID, pi.ID, qwen.ID, gemini.ID, copilot.ID}
	nowMs := 1768471200000.0 + 3600e3
	var in []disc
	for _, id := range ids {
		in = append(in, disc{id, map[string]any{"home": home, "platform": "linux", "vars": map[string]any{}, "now": nowMs}, map[string]any{}})
		in = append(in, disc{id, map[string]any{"home": home, "platform": "linux", "vars": map[string]any{}, "now": nowMs}, map[string]any{"sinceMs": 1768471200000.0 + 20000}})
	}
	res, err := runVibeNode(map[string]any{"discover": in})
	if err != nil {
		t.Fatal(err)
	}
	var want []map[string]any
	if err := json.Unmarshal(res["discover"], &want); err != nil {
		t.Fatal(err)
	}
	for i, d := range in {
		ad := vibeGroup[d.Adapter]
		env := adapters.Env{Home: home, Platform: "linux", Now: nowMs}
		opts := adapters.DiscoverOpts{}
		if s, ok := d.Opts["sinceMs"].(float64); ok {
			opts.SinceMs = s
		}
		refs := []any{}
		for _, r := range ad.Discover(env, opts) {
			m := map[string]any{"adapterId": r.AdapterID, "path": r.Path, "kind": r.Kind, "sessionHint": r.SessionHint}
			if r.ParentHint != "" {
				m["parentHint"] = r.ParentHint
			}
			if l := r.Extra["layout"]; l != "" {
				m["layout"] = l
			}
			refs = append(refs, m)
		}
		dt := ad.Detect(env)
		got := map[string]any{"refs": refs, "detect": map[string]any{"state": dt.State, "reason": dt.Reason}, "roots": ad.Roots(env), "paths": nil}
		if sq, ok := ad.(adapters.SQLite); ok {
			p := sq.SQLitePaths(env, 0)
			if p == nil {
				p = []string{}
			}
			got["paths"] = p
		}
		// Discover order follows the directory walk; compare refs as sets (agy's order is by mtime, so exact).
		w := adaptertest.Canon(want[i]).(map[string]any)
		g := adaptertest.Canon(got).(map[string]any)
		if d.Adapter != agy.ID {
			sortRefs(w["refs"])
			sortRefs(g["refs"])
		}
		if !reflect.DeepEqual(w, g) {
			wj, _ := json.MarshalIndent(w, "", " ")
			gj, _ := json.MarshalIndent(g, "", " ")
			t.Errorf("%s %v:\n want %s\n got  %s", d.Adapter, d.Opts, wj, gj)
		}
	}
}

func sortRefs(v any) {
	refs, _ := v.([]any)
	key := func(x any) string { m, _ := x.(map[string]any); s, _ := m["path"].(string); return s }
	for i := 1; i < len(refs); i++ {
		for j := i; j > 0 && key(refs[j]) < key(refs[j-1]); j-- {
			refs[j], refs[j-1] = refs[j-1], refs[j]
		}
	}
}
