package goose

import (
	"database/sql"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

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

func read(t *testing.T, db *sql.DB, cur any) ([]event.Event, any) {
	t.Helper()
	evs, next, err := New().(adapters.SQLite).SQLiteRead(db, cur, "")
	if err != nil {
		t.Fatal(err)
	}
	return evs, next
}

func naive(ms float64) string { return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02 15:04:05") }

const sessionsDDL = "CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT, session_type TEXT, parent_session_id TEXT, provider_name TEXT, model_config_json TEXT, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, accumulated_cost REAL, recipe_json TEXT)"

// adapters-more: sessions rows (utc text times, sub_agent parent) and ledger tokens; aggregates only without a ledger.
func TestSessionsAndLedger(t *testing.T) {
	home := t.TempDir()
	now := jsx.NowMs()
	dbp := filepath.Join(home, ".local", "share", "goose", "sessions", "sessions.db")
	mk := func(withLedger bool) {
		_ = os.Remove(dbp)
		stamp := naive(now - 30000)
		stmts := []string{sessionsDDL,
			fmt.Sprintf(`INSERT INTO sessions VALUES ('g1','Goose chat','/home/demo/g','%s','%s','user',NULL,'anthropic','{"model_name":"claude-g"}',100,20,0,0,0.3,'RECIPE-SENTINEL')`, stamp, stamp),
			fmt.Sprintf(`INSERT INTO sessions VALUES ('g2','sub','/home/demo/g','%s','%s','sub_agent','g1','anthropic',NULL,0,0,0,0,0,NULL)`, stamp, stamp)}
		if withLedger {
			stmts = append(stmts, "CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL)",
				fmt.Sprintf("INSERT INTO usage_ledger VALUES (NULL,'g1',%d,'claude-g',7,3,1,0,0.1)", int64((now-20000)/1000)),
				fmt.Sprintf("INSERT INTO usage_ledger VALUES (NULL,'g1',%d,'claude-g',8,4,2,0,0.1)", int64((now-10000)/1000)))
		}
		adaptertest.ExecDB(t, dbp, stmts...)
	}
	mk(false)
	a := adaptertest.NewHomeScanner(New(), home).Scan()
	u := adaptertest.LastUsage(a)
	if len(u) != 1 || u[0].Tokens.In != 100 {
		t.Fatalf("usage %+v", u)
	}
	var sub bool
	for _, e := range a {
		sub = sub || (e.SessionID == "g2" && e.ParentSessionID == "g1")
		if e.Key == "goose:g1:session" && math.Abs(e.Ts-(now-30000)) >= 1500 {
			t.Fatalf("naive UTC text not read as UTC: %v vs %v", e.Ts, now-30000)
		}
		if strings.Contains(fmt.Sprintf("%+v", e), "RECIPE-SENTINEL") {
			t.Fatal("recipe_json read")
		}
	}
	if !sub {
		t.Fatal("no sub_agent parent link")
	}
	mk(true)
	b := adaptertest.LastUsage(adaptertest.NewHomeScanner(New(), home).Scan())
	if len(b) != 2 || b[0].Tokens.In+b[1].Tokens.In != 15 {
		t.Fatalf("ledger only, no aggregate on top: %+v", b)
	}
}

// R5-05: a naive-UTC text created_timestamp in usage_ledger is read as UTC, not local time.
func TestNaiveLedgerTimeIsUTC(t *testing.T) {
	prev := time.Local
	time.Local = time.FixedZone("JST", 9*3600)
	defer func() { time.Local = prev }()
	ms := math.Floor((jsx.NowMs()-3600e3)/1000) * 1000
	s := naive(ms)
	db := memDB(t, "CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT)",
		"CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, created_timestamp TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER)",
		fmt.Sprintf("INSERT INTO sessions VALUES ('g1','%s','%s')", s, s),
		fmt.Sprintf("INSERT INTO usage_ledger VALUES (NULL,'g1','%s','m',5,1)", s))
	evs, _ := read(t, db, nil)
	for _, e := range evs {
		if e.Type == "usage" {
			if e.Ts != ms {
				t.Fatalf("ts %v want %v", e.Ts, ms)
			}
			return
		}
	}
	t.Fatal("no usage")
}

const small = "create table sessions(id text, name text, created_at text, updated_at text)"

func fill(n int, ts string) string {
	return fmt.Sprintf("WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM c WHERE i < %d) INSERT INTO sessions SELECT 's'||i, 'old', '%s', '%s' FROM c", n-1, ts, ts)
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

const G = "2026-12-01 10:00:00"

// D4 / bughunt-r3 paging cases.
func TestTieReadOnce(t *testing.T) {
	db := memDB(t, small, fill(2500, G))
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

func TestUpdateDuringTieScan(t *testing.T) {
	db := memDB(t, small, fill(10000, G))
	_, cur := read(t, db, nil)
	exec(t, db, "update sessions set name='RENAMED', updated_at='2026-12-01 10:00:02' where id='s5'", "insert into sessions values('new','n','2026-12-01 10:00:03','2026-12-01 10:00:03')")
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

func TestIdlePoll(t *testing.T) {
	db := memDB(t, small, fill(1500, G))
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

func TestLegacyCursor(t *testing.T) {
	db := memDB(t, small, fill(3, G), "update sessions set name='X', updated_at='2026-12-01 10:00:02' where id='s1'")
	evs, _ := read(t, db, map[string]any{"s": G})
	ids := map[string]bool{}
	for _, e := range sessionEvents(evs) {
		ids[e.SessionID] = true
	}
	if len(ids) != 3 {
		t.Fatalf("%v", ids)
	}
}

func TestUtcMs(t *testing.T) {
	cases := map[string]float64{
		"2023-11-14 22:13:20":       1700000000000,
		"2023-11-14T22:13:20+02:00": 1700000000000 - 2*3600e3,
		" 1700000000 ":              1700000000000,
		"1700000000000":             1700000000000,
	}
	for in, want := range cases {
		if got, ok := UtcMs(in); !ok || got != want {
			t.Errorf("UtcMs(%q) = %v %v, want %v", in, got, ok, want)
		}
	}
	for _, in := range []any{"", "garbage", nil, []byte("1"), true} {
		if _, ok := UtcMs(in); ok {
			t.Errorf("UtcMs(%v) should fail", in)
		}
	}
	if got, ok := UtcMs(int64(1700000000)); !ok || got != 1700000000000 {
		t.Errorf("int64: %v", got)
	}
}

func TestMissingAndBroken(t *testing.T) {
	home := t.TempDir()
	a := New()
	env := harness.Env{Home: home, Platform: "linux"}
	if a.Detect(env).State != "absent" || len(a.(adapters.SQLite).SQLitePaths(env, 0)) != 0 {
		t.Fatal("absent")
	}
	adaptertest.WriteFixture(t, filepath.Join(home, ".local", "share", "goose", "sessions", "sessions.db"), "garbage, not sqlite")
	if a.Detect(env).State != "ok" {
		t.Fatal("present")
	}
	if evs := adaptertest.NewHomeScanner(a, home).Scan(); len(evs) != 0 {
		t.Fatalf("%v", evs)
	}
	root := filepath.Join(home, "gp")
	r := a.Roots(harness.Env{Home: home, Vars: map[string]string{"GOOSE_PATH_ROOT": root}})
	if len(r) != 2 || r[1] != filepath.Join(root, "data", "sessions") {
		t.Fatalf("roots %v", r)
	}
}
