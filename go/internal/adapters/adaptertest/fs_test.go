package adaptertest

// Filesystem-level tests: discover, liveHints, pendingStarts, the claude workflow journal and the omp agent.db
// reader, all against synthetic homes in a temp dir.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/claude"
	"kulis/internal/adapters/codex"
	"kulis/internal/adapters/omp"
	"kulis/internal/harness"
	"kulis/internal/safe"

	// Registers the "sqlite" database/sql driver (the product reads omp's agent.db through it).
	_ "modernc.org/sqlite"
)

const t0 = 1768471200000.0 // 2026-01-15T10:00:00Z

var all = []adapters.Adapter{claude.New(), omp.New(), codex.New()}

func put(t *testing.T, home, rel string, content any) string {
	t.Helper()
	p := filepath.Join(home, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	var b []byte
	switch c := content.(type) {
	case string:
		b = []byte(c)
	case []any:
		var sb strings.Builder
		for _, o := range c {
			j, _ := json.Marshal(o)
			sb.Write(j)
			sb.WriteByte('\n')
		}
		b = []byte(sb.String())
	default:
		b, _ = json.Marshal(c)
	}
	if err := os.WriteFile(p, b, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// fileRecords reads a JSONL file like the tailer: one record per line with its byte offset.
func fileRecords(t *testing.T, p string) []adapters.Record {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	var out []adapters.Record
	off := int64(0)
	for _, l := range strings.Split(string(b), "\n") {
		if l != "" {
			out = append(out, adapters.Record{Raw: []byte(l), Offset: off})
		}
		off += int64(len(l)) + 1
	}
	return out
}

func iso(ms float64) string {
	return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02T15:04:05.000Z")
}

func mkenv(home string) harness.Env {
	return harness.Env{Home: home, Platform: "darwin", Now: t0 + 3_600_000}
}

var discoverAll = adapters.DiscoverOpts{SinceMs: 1e12, MaxFiles: 1000}

func readJSON(p string) []byte {
	b, err := os.ReadFile(p)
	if err != nil || !json.Valid(b) {
		return nil
	}
	return b
}

func parseFile(a adapters.Adapter, ref adapters.SourceRef, now float64) []map[string]any {
	recs := []adapters.Record{}
	if b, err := os.ReadFile(ref.Path); err == nil {
		off := int64(0)
		for _, l := range strings.Split(string(b), "\n") {
			if l != "" {
				recs = append(recs, adapters.Record{Raw: []byte(l), Offset: off})
			}
			off += int64(len(l)) + 1
		}
	}
	var out []map[string]any
	for _, e := range a.Parse(ref, recs, &adapters.ParseCtx{Now: now, FileState: &adapters.FileState{}}) {
		out = append(out, View(e))
	}
	return out
}

const sid = "aaaaaaaa-1111-2222-3333-444444444444"
const proj = "-home-demo-proj"

func claudeUser(id string) map[string]any {
	return map[string]any{"type": "user", "uuid": "u1", "sessionId": id, "cwd": "/home/demo/proj", "timestamp": iso(t0),
		"message": map[string]any{"role": "user", "content": "Add a health endpoint"}}
}

func claudeAssistant(id, msgID, agentID string, sidechain bool) map[string]any {
	m := map[string]any{"type": "assistant", "uuid": "a-" + msgID, "requestId": "req_" + msgID, "sessionId": id,
		"cwd": "/home/demo/proj", "timestamp": iso(t0 + 100), "isSidechain": sidechain,
		"message": map[string]any{"id": msgID, "role": "assistant", "model": "claude-sonnet-4-5",
			"content": []any{map[string]any{"type": "text", "text": "ok"}},
			"usage":   map[string]any{"input_tokens": 3, "output_tokens": 4}}}
	if agentID != "" {
		m["agentId"] = agentID
	}
	return m
}

func TestClaudeSubagentsLinkToParent(t *testing.T) {
	home := t.TempDir()
	put(t, home, ".claude/projects/"+proj+"/"+sid+".jsonl", []any{claudeUser(sid), claudeAssistant(sid, "m1", "", false)})
	put(t, home, ".claude/projects/"+proj+"/"+sid+"/subagents/agent-abc123.jsonl", []any{claudeAssistant(sid, "sub_abc123_1", "abc123", true)})
	put(t, home, ".claude/projects/"+proj+"/"+sid+"/subagents/nested/deeper/agent-def456.jsonl", []any{claudeAssistant(sid, "sub_def456_1", "def456", true)})
	a := claude.New()
	refs := a.Discover(mkenv(home), discoverAll)
	subRe := regexp.MustCompile(`agent-[^/\\]+\.jsonl$`)
	var subs []adapters.SourceRef
	var main *adapters.SourceRef
	for i, r := range refs {
		if subRe.MatchString(r.Path) {
			subs = append(subs, r)
		} else if strings.HasSuffix(r.Path, sid+".jsonl") {
			main = &refs[i]
		}
	}
	if len(subs) != 2 {
		t.Fatalf("want 2 subagent refs (nested included), got %d: %+v", len(subs), refs)
	}
	for _, ref := range subs {
		evs := parseFile(a, ref, t0+1000)
		if len(evs) == 0 {
			t.Fatalf("no events from %s", ref.Path)
		}
		for _, e := range evs {
			if e["parentSessionId"] != sid || e["sessionId"] == sid || e["sessionId"] == "" {
				t.Errorf("subagent event not linked: %v", e)
			}
		}
	}
	if main == nil {
		t.Fatal("main transcript not discovered")
	}
	for _, e := range parseFile(a, *main, t0+1000) {
		if _, ok := e["parentSessionId"]; ok {
			t.Errorf("main session has a parent: %v", e)
		}
	}
}

func TestClaudeLiveHints(t *testing.T) {
	home := t.TempDir()
	put(t, home, ".claude/sessions/4242.json", map[string]any{"pid": 4242, "sessionId": sid, "status": "busy", "updatedAt": t0})
	put(t, home, ".claude/sessions/77.json", map[string]any{"pid": 77, "sessionId": "other", "status": "idle", "updatedAt": t0 + 5})
	put(t, home, ".claude/sessions/4242.key", "SECRET-SENTINEL")
	put(t, home, ".claude/sessions/abc.json", map[string]any{"pid": 1, "sessionId": "nope"})
	put(t, home, ".claude/sessions/notes.txt", "x")
	put(t, home, ".claude/projects/p/1.json", map[string]any{"pid": 1, "sessionId": "nope2"})
	lh := claude.New().(adapters.LiveHinter)
	var seen []string
	hints := lh.LiveHints(mkenv(home), func(p string) []byte { seen = append(seen, p); return readJSON(p) })
	if len(seen) == 0 {
		t.Fatal("nothing read")
	}
	digits := regexp.MustCompile(`^\d+\.json$`)
	for _, p := range seen {
		if !digits.MatchString(filepath.Base(p)) || filepath.Base(filepath.Dir(p)) != "sessions" {
			t.Errorf("read %s", p)
		}
	}
	var pids []int
	for _, h := range hints {
		pids = append(pids, h.Pid)
		if h.Pid == 4242 && (h.SessionID != sid || h.RegistryStatus != "busy" || h.UpdatedAt != t0) {
			t.Errorf("hint 4242 = %+v", h)
		}
	}
	sort.Ints(pids)
	if fmt.Sprint(pids) != "[77 4242]" {
		t.Errorf("pids = %v", pids)
	}
	if strings.Contains(fmt.Sprintf("%+v", hints), "SECRET-SENTINEL") {
		t.Error("key file leaked")
	}
	// readJSON returning nothing, and a missing home, give no hints.
	if n := len(lh.LiveHints(mkenv(home), func(string) []byte { return nil })); n != 0 {
		t.Errorf("nil reader: %d hints", n)
	}
	if n := len(lh.LiveHints(mkenv(filepath.Join(home, "nonexistent")), readJSON)); n != 0 {
		t.Errorf("missing home: %d hints", n)
	}
}

const run = "wf_demo_run1"
const meta = "export const meta = {\n  name: 'demo-flow',\n  description: 'Invented workflow',\n  phases: [\n" +
	"    { title: 'Scout', detail: 'look around' },\n    { title: 'Build', detail: 'make it' },\n    { title: 'Review' },\n  ],\n}\nconst X = 1"

var journal = []any{
	map[string]any{"type": "launched"},
	map[string]any{"type": "started", "key": "k1", "agentId": "ag1", "label": "scout-a", "phase": "Scout"},
	map[string]any{"type": "result", "key": "k1", "agentId": "ag1", "result": map[string]any{"text": "JOURNAL-RESULT-SENTINEL", "big": []any{"x", "y"}}},
	map[string]any{"type": "started", "key": "k2", "agentId": "ag2", "label": "build-a", "phase": "Build"},
}

func workflowHome(t *testing.T, script any, extra map[string]any) string {
	home := t.TempDir()
	base := ".claude/projects/" + proj + "/" + sid
	put(t, home, ".claude/projects/"+proj+"/"+sid+".jsonl", []any{claudeUser(sid)})
	put(t, home, base+"/subagents/workflows/"+run+"/journal.jsonl", journal)
	put(t, home, base+"/workflows/scripts/demo-flow-"+run+".js", script)
	for k, v := range extra {
		put(t, home, base+"/"+k, v)
	}
	return home
}

func journalRef(t *testing.T, home string) adapters.SourceRef {
	t.Helper()
	var js []adapters.SourceRef
	for _, r := range claude.New().Discover(mkenv(home), discoverAll) {
		if strings.HasSuffix(r.Path, "journal.jsonl") {
			js = append(js, r)
		}
	}
	if len(js) != 1 {
		t.Fatalf("want one journal ref, got %+v", js)
	}
	return js[0]
}

func TestClaudeJournalDiscovery(t *testing.T) {
	home := workflowHome(t, meta, map[string]any{
		"subagents/workflows/" + run + "/other.jsonl":       []any{map[string]any{"type": "started"}},
		"subagents/workflows/" + run + "/journal.jsonl.bak": "{}\n",
		"subagents/workflows/" + run + "/notjournal.jsonl":  []any{map[string]any{"type": "started"}},
	})
	ref := journalRef(t, home)
	if !regexp.MustCompile(`[\\/]subagents[\\/]workflows[\\/]` + run + `[\\/]journal\.jsonl$`).MatchString(ref.Path) {
		t.Errorf("journal path %s", ref.Path)
	}
	for _, r := range claude.New().Discover(mkenv(home), discoverAll) {
		if regexp.MustCompile(`other\.jsonl$|\.bak$|notjournal\.jsonl$`).MatchString(r.Path) {
			t.Errorf("discovered %s", r.Path)
		}
	}
}

func TestClaudeJournalEvents(t *testing.T) {
	home := workflowHome(t, meta, nil)
	ref := journalRef(t, home)
	a := claude.New()
	evs := a.Parse(ref, fileRecords(t, ref.Path), &adapters.ParseCtx{Now: t0 + 1000, FileState: &adapters.FileState{}})
	var started [][3]string
	results, plans, phased := 0, 0, 0
	runSeen := false
	for _, e := range evs {
		if e.Plan == nil {
			continue
		}
		plans++
		if e.SessionID != sid || e.Plan.Source != "workflow" {
			t.Errorf("plan event %+v", e)
		}
		if e.Plan.RunID == run {
			runSeen = true
		}
		if j := e.Plan.Journal; j != nil {
			switch j.Type {
			case "started":
				started = append(started, [3]string{j.Phase, j.Label, j.AgentID})
			case "result":
				results++
			}
		}
		if len(e.Plan.Phases) > 0 {
			if phased == 0 && strings.Join(e.Plan.Phases, ",") != "Scout,Build,Review" {
				t.Errorf("phases = %v", e.Plan.Phases)
			}
			phased++
		}
	}
	if plans < 3 || results != 1 || !runSeen || phased == 0 {
		t.Errorf("plans=%d results=%d run=%v phased=%d", plans, results, runSeen, phased)
	}
	if fmt.Sprint(started) != "[[Scout scout-a ag1] [Build build-a ag2]]" {
		t.Errorf("started = %v", started)
	}
	if strings.Contains(fmt.Sprintf("%+v", Views(evs)), "JOURNAL-RESULT-SENTINEL") {
		t.Error("result payload kept")
	}
}

// A FIFO named like the workflow script must not block parse() (and every later scan with it).
func TestClaudeJournalFifoScript(t *testing.T) {
	home := workflowHome(t, meta, nil)
	script := filepath.Join(home, ".claude", "projects", proj, sid, "workflows", "scripts", "demo-flow-"+run+".js")
	if err := os.Remove(script); err != nil {
		t.Fatal(err)
	}
	if exec.Command("mkfifo", script).Run() != nil {
		t.Skip("mkfifo unavailable")
	}
	ref := journalRef(t, home)
	recs := fileRecords(t, ref.Path)
	done := make(chan int)
	go func() {
		done <- len(claude.New().Parse(ref, recs, &adapters.ParseCtx{Now: t0 + 1000, FileState: &adapters.FileState{}}))
	}()
	select {
	case n := <-done:
		if n != len(journal) {
			t.Fatalf("%d events", n)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("parse hangs on a FIFO script")
	}
}

func TestClaudeJournalWithoutPhases(t *testing.T) {
	home := workflowHome(t, `export const meta = { name: "no phases" }`, nil)
	ref := journalRef(t, home)
	evs := claude.New().Parse(ref, fileRecords(t, ref.Path), &adapters.ParseCtx{Now: t0 + 1000, FileState: &adapters.FileState{}})
	hasJournal := false
	for _, e := range evs {
		if e.Plan != nil && e.Plan.Journal != nil {
			hasJournal = true
		}
		if e.Plan != nil && len(e.Plan.Phases) > 0 {
			t.Errorf("phases without meta: %v", e.Plan.Phases)
		}
	}
	if !hasJournal {
		t.Error("journal events missing")
	}
}

func TestClaudeJournalOversizedAndMalformed(t *testing.T) {
	j1, _ := json.Marshal(journal[1])
	j3, _ := json.Marshal(journal[3])
	huge, _ := json.Marshal(map[string]any{"type": "started", "agentId": "agBIG", "label": strings.Repeat("L", 8*1024*1024), "phase": "Scout"})
	home := workflowHome(t, meta, map[string]any{
		"subagents/workflows/" + run + "/journal.jsonl": string(j1) + "\n" + string(huge) + "\n{not json\n" + string(j3) + "\n",
	})
	ref := journalRef(t, home)
	a := claude.New()
	_ = a.Parse(ref, nil, &adapters.ParseCtx{Now: t0, FileState: &adapters.FileState{}})
	var ids []string
	for _, e := range a.Parse(ref, fileRecords(t, ref.Path), &adapters.ParseCtx{Now: t0, FileState: &adapters.FileState{}}) {
		if e.Plan != nil && e.Plan.Journal != nil {
			ids = append(ids, e.Plan.Journal.AgentID)
		}
	}
	s := strings.Join(ids, ",")
	if !strings.Contains(s, "ag1") || !strings.Contains(s, "ag2") {
		t.Errorf("agent ids %v", ids)
	}
}

func TestEmptyAndMissingHomes(t *testing.T) {
	empty := t.TempDir()
	for _, home := range []string{empty, filepath.Join(empty, "kulis-no-such-home")} {
		env := harness.Env{Home: home, Platform: "darwin", Now: t0}
		for _, a := range all {
			if d := a.Detect(env); d.State != "absent" {
				t.Errorf("%s detect on %s = %+v", a.ID(), home, d)
			}
			if refs := a.Discover(env, adapters.DiscoverOpts{MaxFiles: 500}); len(refs) != 0 {
				t.Errorf("%s discovered %v", a.ID(), refs)
			}
		}
	}
	colour := regexp.MustCompile(`^#[0-9a-fA-F]{3,8}$`)
	for _, a := range all {
		if a.Label() == "" || !colour.MatchString(a.Color()) || len(a.Roots(mkenv(empty))) == 0 {
			t.Errorf("%s interface: label %q color %q", a.ID(), a.Label(), a.Color())
		}
	}
}

func TestGarbageTrees(t *testing.T) {
	home := t.TempDir()
	junk := "{not json\n\x00\xff\xfe garbage \n[1,2,3]\n"
	for _, rel := range []string{
		".claude/projects/p/x.jsonl", ".claude/projects/p/y/subagents/agent-z.jsonl", ".claude/sessions/12.json",
		".codex/sessions/2026/01/15/rollout-2026-01-15T10-00-00-abc.jsonl", ".codex/history.jsonl",
		".omp/agent/sessions/-x/2026-01-15T10-00-00-000Z_a.jsonl", ".omp/agent/agent.db",
	} {
		put(t, home, rel, junk)
	}
	env := mkenv(home)
	for _, a := range all {
		d := a.Detect(env)
		if d.State != "ok" && d.State != "absent" && d.State != "unknown-format" {
			t.Errorf("%s detect = %+v", a.ID(), d)
		}
		for _, r := range a.Discover(env, adapters.DiscoverOpts{SinceMs: 1e12, MaxFiles: 500}) {
			if (r.Kind != "jsonl" && r.Kind != "sqlite" && r.Kind != "mtime" && r.Kind != "json") || r.Path == "" {
				t.Errorf("%s ref %+v", a.ID(), r)
			}
			_ = parseFile(a, r, t0)
		}
	}
}

func makeOmpDB(t *testing.T, home string, corrupt bool) string {
	t.Helper()
	p := filepath.Join(home, ".omp", "agent", "agent.db")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if corrupt {
		put(t, home, ".omp/agent/agent.db", strings.Repeat("this is not sqlite \x00\x00\x00 garbage", 50))
		return p
	}
	db, err := sql.Open("sqlite", p)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{
		`CREATE TABLE model_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, provider TEXT,
		 input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, timestamp INTEGER, created_at INTEGER)`,
		`CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, token TEXT)`,
		`INSERT INTO auth_credentials (token) VALUES ('SENTINEL-SECRET')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO model_usage (session_id, model, provider, input_tokens, output_tokens, cache_read_tokens,
		cache_write_tokens, cost, timestamp, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
		"omp-sess-1", "z-ai/glm-4.7", "nvidia-nim", 11, 22, 3, 4, 0.5, int64(t0), int64(t0)); err != nil {
		t.Fatal(err)
	}
	return p
}

func ompSession(id string) []any {
	return []any{
		map[string]any{"type": "session", "version": 3, "id": id, "timestamp": iso(t0), "cwd": "/home/demo/ompproj"},
		map[string]any{"type": "model_usage", "id": "mu1", "timestamp": iso(t0 + 3000), "provider": "nvidia-nim", "model": "z-ai/glm-4.7",
			"usage": map[string]any{"input": 100, "output": 40, "cacheRead": 7, "cacheWrite": 3, "cost": map[string]any{"total": 0.0123}}},
	}
}

func TestOmpAgentDB(t *testing.T) {
	home := t.TempDir()
	put(t, home, ".omp/agent/sessions/-home-demo-ompproj/a.jsonl", ompSession("omp-sess-1"))
	env := mkenv(home)
	dbPath := makeOmpDB(t, home, false)
	src := omp.New().(adapters.SQLite)
	paths := src.SQLitePaths(env, 0)
	if len(paths) != 1 || paths[0] != dbPath {
		t.Fatalf("SQLitePaths = %v, want %s", paths, dbPath)
	}
	before, _ := os.Stat(dbPath)
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	evs, cursor, err := src.SQLiteRead(db, nil, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 1 {
		t.Fatalf("events = %v", Views(evs))
	}
	for _, e := range evs {
		v := View(e)
		if e.Harness != "omp" || e.Type != "usage" || e.SessionID != "@omp-db" { // the pseudo-session for agent.db rows
			t.Errorf("event %v", v)
		}
		tk, _ := v["tokens"].(map[string]any)
		if tk["in"] != int64(11) && fmt.Sprint(tk["in"]) != "11" {
			t.Errorf("tokens %v", tk)
		}
	}
	if strings.Contains(fmt.Sprintf("%v", Views(evs)), "SENTINEL") {
		t.Error("auth table read")
	}
	again, _, err := src.SQLiteRead(db, cursor, dbPath)
	if err != nil || len(again) != 0 {
		t.Errorf("second read from cursor: %d events, %v", len(again), err)
	}
	if _, err := db.Exec(`DELETE FROM model_usage`); err == nil {
		t.Error("read-only handle accepted a write")
	}
	after, _ := os.Stat(dbPath)
	if !after.ModTime().Equal(before.ModTime()) || after.Size() != before.Size() {
		t.Error("db touched")
	}
}

func TestOmpCorruptOrMissingDB(t *testing.T) {
	for _, corrupt := range []bool{false, true} {
		home := t.TempDir()
		put(t, home, ".omp/agent/sessions/-home-demo-ompproj/a.jsonl", ompSession("omp-sess-1"))
		if corrupt {
			makeOmpDB(t, home, true)
		}
		env := mkenv(home)
		a := omp.New()
		_ = a.Detect(env)
		refs := a.Discover(env, adapters.DiscoverOpts{SinceMs: 1e12, MaxFiles: 100})
		jsonl := false
		for _, r := range refs {
			if r.Kind == "jsonl" {
				jsonl = true
			}
		}
		if !jsonl {
			t.Errorf("corrupt=%v: no jsonl ref in %+v", corrupt, refs)
		}
		if corrupt {
			db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(home, ".omp", "agent", "agent.db"))+"?mode=ro")
			if err == nil {
				_, _, _ = a.(adapters.SQLite).SQLiteRead(db, nil, "") // an error or nothing
				db.Close()
			}
		}
	}
}

func ompHome(t *testing.T) string {
	home := t.TempDir()
	for _, d := range []string{".omp/agent/sessions", ".omp/debug"} {
		if err := os.MkdirAll(filepath.Join(home, filepath.FromSlash(d)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return home
}

func ready(t *testing.T, home string, pid int, startedAt float64) {
	put(t, home, fmt.Sprintf(".omp/debug/%d.ready", pid), map[string]any{"pid": pid, "startedAt": startedAt + 0.5})
}

func stamp(ms float64) string {
	return strings.NewReplacer(":", "-", ".", "-").Replace(iso(ms))
}

func ompSessionFile(t *testing.T, home, slug string, bornMs float64) string {
	return put(t, home, fmt.Sprintf(".omp/agent/sessions/%s/%s_01a2-%d.jsonl", slug, stamp(bornMs), int64(bornMs)), "")
}

func pending(home string) []adapters.PendingStart {
	return omp.New().(adapters.PendingStarter).PendingStarts(harness.Env{Home: home}, readJSON)
}

func TestOmpPendingStartCwd(t *testing.T) {
	home := ompHome(t)
	work := filepath.Join(home, "Work", "proj")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	now := float64(time.Now().UnixMilli())
	ready(t, home, 4242, now)
	slugDir := filepath.Join(home, ".omp", "agent", "sessions", "-Work-proj")
	if err := os.Mkdir(slugDir, 0o755); err != nil {
		t.Fatal(err)
	}
	got := pending(home)
	if len(got) != 1 || got[0].Pid != 4242 || got[0].StartedAt != now {
		t.Fatalf("pending = %+v", got)
	}
	// The cwd comes from the folder's birth time; skip that part where the filesystem does not report one.
	if b := birth(slugDir); b > 0 && got[0].Cwd != work {
		t.Errorf("cwd = %q, want %q", got[0].Cwd, work)
	}
}

func TestOmpPendingStartClaimedBySessionFile(t *testing.T) {
	home := ompHome(t)
	now := float64(time.Now().UnixMilli())
	ready(t, home, 11, now)
	ready(t, home, 12, now+1000)
	ompSessionFile(t, home, "-a", now+150) // the new session of pid 11 (nearest)
	got := pending(home)
	if len(got) != 1 || got[0].Pid != 12 {
		t.Fatalf("pending = %+v", got)
	}
	// pid 12 resumed an old session (old name) that it wrote after it started.
	old := ompSessionFile(t, home, "-b", now-3_600_000)
	tm := time.UnixMilli(int64(now + 2000))
	if err := os.Chtimes(old, tm, tm); err != nil {
		t.Fatal(err)
	}
	if got := pending(home); len(got) != 0 {
		t.Errorf("pending after resume = %+v", got)
	}
}

func TestOmpPendingStartMalformed(t *testing.T) {
	home := ompHome(t)
	now := float64(time.Now().UnixMilli())
	put(t, home, ".omp/debug/5.ready", "not json")
	put(t, home, ".omp/debug/6.ready", map[string]any{"pid": 7, "startedAt": now})
	put(t, home, ".omp/debug/8.ready", map[string]any{"pid": 8})
	put(t, home, ".omp/debug/x.ready", map[string]any{"pid": 9, "startedAt": now})
	if got := pending(home); len(got) != 0 {
		t.Errorf("pending = %+v", got)
	}
	if got := pending(""); len(got) != 0 {
		t.Errorf("no home: %+v", got)
	}
	if got := omp.New().(adapters.PendingStarter).PendingStarts(harness.Env{Home: home}, nil); len(got) != 0 {
		t.Errorf("nil reader: %+v", got)
	}
}

// ompCustomSession writes a session as omp --session-dir does: the transcript in dir and a pointer to it below ~/.omp.
func ompCustomSession(t *testing.T, home, dir, id string, bornMs float64) string {
	t.Helper()
	p := put(t, dir, stamp(bornMs)+"_"+id+".jsonl", ompSession(id))
	put(t, home, ".omp/agent/custom-session-files/"+id, p)
	return p
}

func TestOmpCustomSessionDir(t *testing.T) {
	home, dir := ompHome(t), t.TempDir()
	now := float64(time.Now().UnixMilli())
	normal := ompSessionFile(t, home, "-a", now)
	main := ompCustomSession(t, home, dir, "cust-1", now)
	nested := put(t, strings.TrimSuffix(main, ".jsonl"), "sub/one.jsonl", ompSession("x"))
	// The folder can be anything: nothing else in it is a transcript, and it is not walked.
	other := []string{
		put(t, dir, "notes.jsonl", "{}"),
		put(t, dir, "deep/"+filepath.Base(main), "{}"),
		put(t, strings.TrimSuffix(main, ".jsonl"), "changes.jsonl", "{}"),
	}
	env := harness.Env{Home: home}
	got := map[string]adapters.SourceRef{}
	for _, r := range omp.New().Discover(env, adapters.DiscoverOpts{}) {
		got[r.Path] = r
		if !safe.IsAllowedPath("omp", r.Path, env) {
			t.Errorf("found but not readable: %s", r.Path)
		}
	}
	if len(got) != 3 || got[normal].Path == "" {
		t.Fatalf("found %+v", got)
	}
	if r := got[main]; r.SessionHint != "cust-1" || r.ParentHint != "" {
		t.Errorf("main = %+v", r)
	}
	if r := got[nested]; r.SessionHint != "cust-1:sub/one" || r.ParentHint != "cust-1" {
		t.Errorf("nested = %+v", r)
	}
	for _, p := range other[:2] {
		if safe.IsAllowedPath("omp", p, env) {
			t.Errorf("readable: %s", p)
		}
	}
}

func TestOmpCustomSessionPointersAreChecked(t *testing.T) {
	home, dir := ompHome(t), t.TempDir()
	name := "2026-01-15T10-00-00-000Z_a.jsonl"
	for i, c := range []string{"", "relative/" + name, filepath.Join(dir, "secret.jsonl"), filepath.Join(dir, "auth.json"),
		filepath.Join(dir, name) + "\n" + filepath.Join(dir, name), `\\host\share\` + name, dir, strings.Repeat("x", 5000)} {
		put(t, home, fmt.Sprintf(".omp/agent/custom-session-files/%d", i), c)
	}
	spec, _ := harness.Get("omp")
	for _, d := range spec.AllDirs(harness.Env{Home: home}) {
		if !strings.HasPrefix(d, filepath.Join(home, ".omp")) {
			t.Errorf("a bad pointer opened %s", d)
		}
	}
}

// A running omp whose transcript is in a folder of its own is not a start without a session.
func TestOmpPendingStartClaimedByCustomSession(t *testing.T) {
	home := ompHome(t)
	now := float64(time.Now().UnixMilli())
	ready(t, home, 21, now)
	ompCustomSession(t, home, t.TempDir(), "cust-2", now+150)
	if got := pending(home); len(got) != 0 {
		t.Errorf("pending = %+v", got)
	}
}

func birth(p string) float64 { return safe.BirthtimeMs(p) }
