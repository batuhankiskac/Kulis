package opencode

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

const T = 1_700_000_000_000

func memDB(t *testing.T, stmts ...string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	exec(t, db, stmts...)
	return db
}

func exec(t *testing.T, db *sql.DB, stmts ...string) {
	t.Helper()
	for _, q := range stmts {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%v: %s", err, q)
		}
	}
}

func fill(n int, t any) string {
	return fmt.Sprintf("WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM c WHERE i < %d) INSERT INTO session SELECT 's'||i, 'old', %v, %v FROM c", n-1, t, t)
}

func read(t *testing.T, db *sql.DB, cur any) ([]event.Event, any) {
	t.Helper()
	evs, next, err := New().(adapters.SQLite).SQLiteRead(db, cur, "")
	if err != nil {
		t.Fatal(err)
	}
	return evs, next
}

func sessionEvents(evs []event.Event) []event.Event {
	var out []event.Event
	for _, e := range evs {
		if strings.HasSuffix(e.Key, ":session") {
			out = append(out, e)
		}
	}
	return out
}

const small = "create table session(id text, title text, time_created integer, time_updated integer)"

// v1 schema, messages carry usage, parts carry tools, parent_id links, updates re-read by time_updated.
func TestV1Schema(t *testing.T) {
	home := t.TempDir()
	dbp := filepath.Join(home, ".local", "share", "opencode", "opencode.db")
	now := int64(jsx.NowMs())
	tt := now - 30000
	asst := func(out int) string {
		return fmt.Sprintf(`{"role":"assistant","modelID":"m-1","providerID":"prov","cost":0.5,"finish":"stop","time":{"created":%d,"completed":%d},"tokens":{"input":10,"output":%d,"reasoning":2,"cache":{"read":7,"write":1}}}`, tt, tt+5, out)
	}
	adaptertest.ExecDB(t, dbp,
		"CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, share_url TEXT)",
		"CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
		"CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
		"CREATE TABLE credential (id TEXT, value TEXT)",
		"INSERT INTO credential VALUES ('c', 'SENTINEL-NEVER-READ')",
		fmt.Sprintf("INSERT INTO session VALUES ('ses_root', NULL, '/home/demo/o', 'Root', %d, %d, 'https://share.invalid/x')", tt, tt+10),
		fmt.Sprintf("INSERT INTO session VALUES ('ses_child', 'ses_root', '/home/demo/o', 'Child', %d, %d, NULL)", tt+1, tt+11),
		fmt.Sprintf("INSERT INTO message VALUES ('msg_1', 'ses_root', %d, %d, '%s')", tt, tt+5, asst(4)),
		fmt.Sprintf(`INSERT INTO message VALUES ('msg_u', 'ses_root', %d, %d, '{"role":"user"}')`, tt, tt+1),
		fmt.Sprintf(`INSERT INTO part VALUES ('prt_1', 'msg_1', 'ses_root', %d, %d, '{"type":"tool","tool":"bash","callID":"call_1","state":{"status":"completed","input":{"command":"ls"}}}')`, tt, tt+3),
	)
	sc := adaptertest.NewHomeScanner(New(), home)
	e1 := sc.Scan()
	u := adaptertest.LastUsage(e1)
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 10, Out: 6, CacheRead: 7, CacheWrite: 1}) || *u[0].ReportedCost != 0.5 || u[0].Model != "m-1" {
		t.Fatalf("usage %+v", u)
	}
	var child, tool bool
	for _, e := range e1 {
		child = child || (e.Type == "session" && e.SessionID == "ses_child" && e.ParentSessionID == "ses_root")
		tool = tool || (e.Type == "tool" && e.Tool.Name == "bash" && e.Tool.Summary == "ls")
		if strings.Contains(fmt.Sprintf("%+v", e), "SENTINEL") {
			t.Fatal("credential table read")
		}
	}
	if !child || !tool {
		t.Fatalf("child %v tool %v", child, tool)
	}
	// streaming update: the same message row finalised later with more tokens -> same key, new values
	adaptertest.ExecDB(t, dbp, fmt.Sprintf("UPDATE message SET time_updated = %d, data = '%s' WHERE id = 'msg_1'", tt+9000, asst(40)))
	var u2 *event.Event
	for _, e := range adaptertest.LastUsage(sc.Scan()) {
		if e.Key == u[0].Key {
			e := e
			u2 = &e
		}
	}
	if u2 == nil || u2.Tokens.Out != 42 {
		t.Fatalf("updated row not re-delivered: %+v", u2)
	}
}

// v2 schema, session_v2 token columns become one replace-by-key aggregate; message is ignored.
func TestV2Schema(t *testing.T) {
	home := t.TempDir()
	now := int64(jsx.NowMs())
	adaptertest.ExecDB(t, filepath.Join(home, ".local", "share", "opencode", "opencode.db"),
		"CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER)",
		"CREATE TABLE message (id TEXT, session_id TEXT, time_updated INTEGER, data TEXT)",
		fmt.Sprintf(`INSERT INTO message VALUES ('m', 'ses_2', %d, '{"role":"assistant","tokens":{"input":999,"output":999}}')`, now),
		fmt.Sprintf(`INSERT INTO session_v2 VALUES ('ses_2', NULL, '/home/demo/o2', 'T', '{"id":"model-v2","providerID":"pv"}', 1.25, 100, 10, 5, 50, 7, %d, %d)`, now-20000, now-19900))
	u := adaptertest.LastUsage(adaptertest.NewHomeScanner(New(), home).Scan())
	if len(u) != 1 || *u[0].Tokens != (event.Tokens{In: 100, Out: 15, CacheRead: 50, CacheWrite: 7}) || u[0].Model != "model-v2" || u[0].Provider != "pv" {
		t.Fatalf("usage %+v", u)
	}
}

// A session without time_created starts at its last update, not now.
func TestNoTimeCreated(t *testing.T) {
	db := memDB(t, "create table session(id text,parent_id text,directory text,title text,time_created int,time_updated int)",
		"create table message(id text,session_id text,time_created int,time_updated int,data text)",
		"create table part(id text,session_id text,time_updated int,data text)",
		"insert into session values('s1',null,'/x','t',0,1700000000000)")
	evs, _ := read(t, db, nil)
	for _, e := range evs {
		if e.Key == "opencode:s1:session" {
			if e.Ts != 1700000000000 {
				t.Fatalf("ts %v", e.Ts)
			}
			return
		}
	}
	t.Fatal("no session start event")
}

// A 2500-row tie is read fully, each row exactly once across reads.
func TestTieReadOnce(t *testing.T) {
	db := memDB(t, small, fill(2500, T))
	var cur any
	count := map[string]int{}
	for r := 0; r < 6; r++ {
		evs, next := read(t, db, cur)
		cur = next
		for _, e := range sessionEvents(evs) {
			count[e.SessionID]++
		}
	}
	if len(count) != 2500 {
		t.Fatalf("%d sessions", len(count))
	}
	for id, n := range count {
		if n != 1 {
			t.Fatalf("%s read %d times", id, n)
		}
	}
}

// An update to an already-read row between reads of a multi-read tie scan is delivered.
func TestUpdateDuringTieScan(t *testing.T) {
	db := memDB(t, small, fill(10000, T))
	_, cur := read(t, db, nil)
	exec(t, db, fmt.Sprintf("update session set title='RENAMED', time_updated=%d where id='s5'", T+2000), fmt.Sprintf("insert into session values('new','n',%d,%d)", T+3000, T+3000))
	found := false
	for k := 0; k < 5; k++ {
		evs, next := read(t, db, cur)
		cur = next
		for _, e := range evs {
			found = found || (e.SessionID == "s5" && e.Title == "RENAMED")
		}
	}
	if !found {
		t.Fatal("update not delivered")
	}
}

// An idle poll after everything is read emits nothing, even with a tie at the newest timestamp.
func TestIdlePoll(t *testing.T) {
	db := memDB(t, small, fill(1500, T))
	var cur any
	total := 0
	for k := 0; k < 6; k++ {
		evs, next := read(t, db, cur)
		cur = next
		total += len(sessionEvents(evs))
		if k >= 2 && len(evs) > 5 {
			t.Fatalf("idle read %d emitted %d", k, len(evs))
		}
	}
	if total != 1500 {
		t.Fatalf("total %d", total)
	}
}

// A legacy cursor without rowid fields still works.
func TestLegacyCursor(t *testing.T) {
	db := memDB(t, small, fill(3, T), fmt.Sprintf("update session set title='X', time_updated=%d where id='s1'", T+2000))
	evs, _ := read(t, db, map[string]any{"s": float64(T)})
	ids := map[string]bool{}
	for _, e := range sessionEvents(evs) {
		ids[e.SessionID] = true
	}
	if len(ids) != 3 {
		t.Fatalf("%v", ids)
	}
}

// A same-timestamp row written behind the cursor while the timestamp is recent is still delivered.
func TestRecentSameTick(t *testing.T) {
	now := int64(jsx.NowMs())
	db := memDB(t, small, fmt.Sprintf("insert into session values('a','a',%d,%d)", now, now), fmt.Sprintf("insert into session values('b','b',%d,%d)", now-10, now-10))
	_, cur := read(t, db, nil)
	exec(t, db, fmt.Sprintf("update session set title='late', time_updated=%d where id='b'", now), fmt.Sprintf("insert into session values('c','c',%d,%d)", now, now))
	evs, _ := read(t, db, cur)
	var b, c bool
	for _, e := range evs {
		b = b || (e.SessionID == "b" && e.Title == "late")
		c = c || e.SessionID == "c"
	}
	if !b || !c {
		t.Fatalf("b %v c %v", b, c)
	}
}

// A corrupt / non-sqlite file and a denied-only schema never fail the read.
func TestBrokenDatabases(t *testing.T) {
	db := memDB(t, "create table credential(id text)", "create table account(id text)")
	evs, next := read(t, db, nil)
	if len(evs) != 0 || next == nil {
		t.Fatalf("%v %v", evs, next)
	}
	home := t.TempDir()
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "opencode", "opencode.db"), "not a sqlite file at all")
	if got := adaptertest.NewHomeScanner(New(), home).Scan(); len(got) != 0 {
		t.Fatalf("%v", got)
	}
}

func TestRootsAndDetect(t *testing.T) {
	home := t.TempDir()
	a := New()
	env := harness.Env{Home: home, Platform: "linux"}
	if d := a.Detect(env); d.State != "absent" {
		t.Fatalf("%+v", d)
	}
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "opencode", "storage", "session", "x.json"), "{}")
	if d := a.Detect(env); d.State != "unknown-format" {
		t.Fatalf("legacy storage: %+v", d)
	}
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "opencode", "opencode-beta.db"), "")
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "opencode", "opencode.db-wal"), "")
	if d := a.Detect(env); d.State != "ok" {
		t.Fatalf("%+v", d)
	}
	if p := a.(adapters.SQLite).SQLitePaths(env, 0); len(p) != 1 || filepath.Base(p[0]) != "opencode-beta.db" {
		t.Fatalf("paths %v", p)
	}
	xdg := filepath.Join(home, "xdg")
	if r := a.Roots(harness.Env{Home: home, Vars: map[string]string{"XDG_DATA_HOME": xdg}}); len(r) != 1 || r[0] != filepath.Join(xdg, "opencode") {
		t.Fatalf("roots %v", r)
	}
	if d := a.Discover(env, adapters.DiscoverOpts{}); len(d) != 0 || len(a.Parse(adapters.SourceRef{}, nil, nil)) != 0 {
		t.Fatal("no file refs")
	}
}

// Part rows hold whole tool outputs: a first read must not keep pages of them in memory at once.
func TestPartRowsNotHeld(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	defer db.Close()
	exec(t, db, `PRAGMA synchronous=OFF`, `CREATE TABLE session(id TEXT, time_updated INTEGER)`, `CREATE TABLE part(id TEXT, session_id TEXT, time_updated INTEGER, data TEXT)`,
		`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<600)
		 INSERT INTO part SELECT 'p'||i, 's', 1768471200000+i, '{"type":"tool","tool":"bash","state":{"input":{"command":"ls"},"output":"'||printf('%.*c', 60000, 'x')||'"}}' FROM c`)
	defer debug.SetGCPercent(debug.SetGCPercent(10)) // else garbage counts too, and how much depends on the load
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	base, peak := m.HeapAlloc, uint64(0)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				var s runtime.MemStats
				runtime.ReadMemStats(&s)
				peak = max(peak, s.HeapAlloc)
			}
		}
	}()
	evs, _ := read(t, db, nil)
	close(stop)
	<-done
	if len(evs) != 600 {
		t.Fatalf("%d events", len(evs))
	}
	if peak > base+24<<20 {
		t.Fatalf("heap grew by %d MB for 36 MB of rows", (peak-base)>>20)
	}
}
