package agy

// Ports of the agy cases in the original JS test adapters-more, adapter-degrade (AC1), bughunt-r5-adapters (R5-02) and
// bughunt-r25 (R66-01), with protobuf blobs built here.

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/vibe/vibetest"
	"kulis/internal/event"

	// Registers the "sqlite" database/sql driver (the core opens conversation databases through it).
	_ "modernc.org/sqlite"
)

func vi(n uint64) []byte {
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
func fv(f int, n uint64) []byte { return append(vi(uint64(f<<3)), vi(n)...) }
func fb(f int, b []byte) []byte {
	return append(append(vi(uint64(f<<3|2)), vi(uint64(len(b)))...), b...)
}
func cat(bs ...[]byte) []byte { return bytes.Join(bs, nil) }
func tsMsg(ms int64) []byte   { return cat(fv(1, uint64(ms/1000)), fv(2, uint64(ms%1000)*1e6)) }

const nowMs = int64(1768471200000)

func usageMsg(i, o, cw, cr uint64) []byte {
	parts := [][]byte{fv(1, 1533), fv(2, i), fv(3, o)}
	if cw != 0 {
		parts = append(parts, fv(4, cw))
	}
	return cat(append(parts, fv(5, cr), fv(6, 24))...)
}

func stepMd(ms int64, u []byte) []byte {
	b := cat(fb(1, tsMsg(ms)), fb(8, tsMsg(ms+2000)))
	if u != nil {
		b = cat(b, fb(9, u))
	}
	return b
}

func genMd(model, root string) []byte {
	return fb(1, cat(fv(3, 1533), fb(19, []byte(model)), fb(20, cat(fb(1, []byte("root_cascade_id")), fb(2, []byte(root))))))
}

func open(t *testing.T, p string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", p)
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func exec(t *testing.T, db *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

func readOnly(p string) (*sql.DB, error) { return sql.Open("sqlite", "file:"+p+"?mode=ro") }

func TestMissingHome(t *testing.T) {
	env := adapters.Env{Home: filepath.Join(t.TempDir(), "nope"), Platform: "linux", Now: float64(nowMs)}
	if New().Detect(env).State != "absent" || len(New().Discover(env, adapters.DiscoverOpts{})) != 0 || len(New().(adapters.SQLite).SQLitePaths(env, 0)) != 0 {
		t.Fatal("missing home must be absent")
	}
}

func TestUsageModelTimestampsParentAndInFlight(t *testing.T) {
	home := t.TempDir()
	cid := "66666666-6666-4666-8666-666666666666"
	dbp := filepath.Join(home, ".gemini", "antigravity", "conversations", cid+".db")
	if err := os.MkdirAll(filepath.Dir(dbp), 0o755); err != nil {
		t.Fatal(err)
	}
	db := open(t, dbp)
	exec(t, db, `CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer DEFAULT 0, PRIMARY KEY (idx))`)
	exec(t, db, `CREATE TABLE gen_metadata (idx integer, data blob, size integer DEFAULT 0, PRIMARY KEY (idx))`)
	ins := `INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?,?,?,?,?)`
	payload := []byte("PAYLOAD-SENTINEL")
	exec(t, db, ins, 0, 14, 3, stepMd(nowMs-90000, nil), payload)
	exec(t, db, ins, 1, 15, 3, stepMd(nowMs-80000, usageMsg(1000, 50, 0, 4000)), payload)
	exec(t, db, ins, 2, 132, 3, stepMd(nowMs-70000, nil), nil)
	exec(t, db, ins, 3, 15, 3, stepMd(nowMs-60000, usageMsg(200, 20, 5, 6000)), nil)
	exec(t, db, ins, 4, 15, 0, stepMd(nowMs-50000, nil), nil) // in flight
	root := "77777777-7777-4777-8777-777777777777"
	exec(t, db, `INSERT INTO gen_metadata (idx, data) VALUES (?,?)`, 0, genMd("model-a", root))
	exec(t, db, `INSERT INTO gen_metadata (idx, data) VALUES (?,?)`, 1, genMd("model-b", root))
	db.Close()
	if err := vibetest.Put(filepath.Join(home, ".gemini", "antigravity", "brain", cid, "x.md"), "n"); err != nil {
		t.Fatal(err)
	}
	env := adapters.Env{Home: home, Platform: "linux", Now: float64(nowMs) + 3600e3}
	if New().Detect(env).State != "ok" {
		t.Fatal("detect")
	}
	s := &vibetest.Scanner{Ad: New(), Env: env, Open: readOnly}
	e1 := s.Scan()
	u := vibetest.Usage(e1)
	if len(u) != 2 {
		t.Fatalf("usage %d", len(u))
	}
	if *u[0].Tokens != (event.Tokens{In: 1000, Out: 50, CacheRead: 4000}) || *u[1].Tokens != (event.Tokens{In: 200, Out: 20, CacheRead: 6000, CacheWrite: 5}) {
		t.Fatalf("tokens %+v %+v", *u[0].Tokens, *u[1].Tokens)
	}
	if u[0].Model != "model-a" || u[1].Model != "model-b" || u[0].Provider != "google" {
		t.Fatalf("models %s %s", u[0].Model, u[1].Model)
	}
	if math.Abs(u[0].Ts-float64(nowMs-78000)) >= 1000 {
		t.Errorf("completion time %v", u[0].Ts)
	}
	var parent, mtime bool
	for _, e := range e1 {
		parent = parent || (e.ParentSessionID == root && e.InferredParent)
		mtime = mtime || e.Key == "agy:"+cid+":mtime"
	}
	if !parent || !mtime {
		t.Fatalf("parent %v mtime %v", parent, mtime)
	}
	if b, _ := json.Marshal(e1); strings.Contains(string(b), "SENTINEL") {
		t.Fatal("payload leaked")
	}
	// The in-flight step completes later (+ its gen row): picked up exactly once.
	w := open(t, dbp)
	exec(t, w, `UPDATE steps SET status = 3, metadata = ? WHERE idx = 4`, stepMd(nowMs-50000, usageMsg(30, 3, 0, 7000)))
	exec(t, w, `INSERT INTO gen_metadata (idx, data) VALUES (?,?)`, 2, genMd("model-b", root))
	w.Close()
	var u2 []event.Event
	for _, e := range vibetest.Usage(s.Scan()) {
		if strings.Contains(e.Key, ":step:") {
			u2 = append(u2, e)
		}
	}
	if len(u2) != 1 || u2[0].Key != "agy:"+cid+":step:4" || u2[0].Tokens.CacheRead != 7000 {
		t.Fatalf("second scan %+v", u2)
	}
}

func TestUnknownSchemaOrRandomBytes(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".gemini", "antigravity", "conversations")
	if err := vibetest.Put(filepath.Join(dir, "88888888-8888-4888-8888-888888888888.db"), "not a sqlite file at all"); err != nil {
		t.Fatal(err)
	}
	db := open(t, filepath.Join(dir, "99999999-9999-4999-8999-999999999999.db"))
	exec(t, db, `CREATE TABLE other (a)`)
	db.Close()
	s := &vibetest.Scanner{Ad: New(), Env: adapters.Env{Home: home, Platform: "linux", Now: float64(nowMs)}, Open: readOnly}
	evs := s.Scan()
	if len(vibetest.Usage(evs)) != 0 {
		t.Fatal("usage from junk")
	}
	n := 0
	for _, e := range evs {
		if strings.HasSuffix(e.Key, ":mtime") {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("mtime sessions %d", n)
	}
}

// R5-02: a model response at steps.idx 0 that completes after the first scan is still read.
func TestResponseAtIdxZeroCompletesLater(t *testing.T) {
	dbp := filepath.Join(t.TempDir(), "88888888-8888-4888-8888-888888888888.db")
	db := open(t, dbp)
	defer db.Close()
	exec(t, db, `CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, PRIMARY KEY (idx))`)
	exec(t, db, `CREATE TABLE gen_metadata (idx integer, data blob, PRIMARY KEY (idx))`)
	exec(t, db, `INSERT INTO steps VALUES (?,?,?,?)`, 0, 15, 0, fb(9, cat(fv(2, 100), fv(3, 50))))
	sq := New().(adapters.SQLite)
	e1, c1, err := sq.SQLiteRead(db, nil, dbp, 0)
	if err != nil || len(vibetest.Usage(e1)) != 0 {
		t.Fatalf("in flight read: %v %v", e1, err)
	}
	// The cursor survives a JSON round trip (the registry persists it).
	b, _ := json.Marshal(c1)
	var back any
	_ = json.Unmarshal(b, &back)
	exec(t, db, `UPDATE steps SET status = 3 WHERE idx = 0`)
	e2, _, err := sq.SQLiteRead(db, back, dbp, 0)
	u := vibetest.Usage(e2)
	if err != nil || len(u) != 1 || u[0].Tokens.In != 100 {
		t.Fatalf("second read %+v %v (cursor %s)", e2, err, b)
	}
}

// R66-01: a response step without metadata still takes its gen_metadata ordinal.
func TestResponseWithoutMetadataKeepsOrdinal(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "r66.sqlite"))
	defer db.Close()
	exec(t, db, `create table steps(idx integer primary key, step_type, status, metadata blob, step_payload blob)`)
	exec(t, db, `create table gen_metadata(idx integer primary key, data blob)`)
	msg := func(in, out byte) []byte { return []byte{0x4a, 4, 0x10, in, 0x18, out} }
	gen := func(model string) []byte {
		g := append([]byte{0x9a, 1, byte(len(model))}, model...)
		return append([]byte{0x0a, byte(len(g))}, g...)
	}
	exec(t, db, `insert into steps values(?,?,?,?,?)`, 0, 15, 3, nil, nil)
	exec(t, db, `insert into steps values(?,?,?,?,?)`, 1, 15, 3, msg(10, 20), nil)
	exec(t, db, `insert into gen_metadata values(?,?)`, 0, gen("model-A"))
	exec(t, db, `insert into gen_metadata values(?,?)`, 1, gen("model-B"))
	evs, next, err := New().(adapters.SQLite).SQLiteRead(db, nil, "/nonexistent/11111111-1111-1111-1111-111111111111.db", 0)
	if err != nil {
		t.Fatal(err)
	}
	var u *event.Event
	for i, e := range evs {
		if e.Type == "usage" {
			u = &evs[i]
			break
		}
	}
	if u == nil || u.Model != "model-B" {
		b, _ := json.Marshal(evs)
		t.Fatalf("events %s", b)
	}
	if c := next.(Cursor); c.N != 2 {
		t.Fatalf("cursor %+v", c)
	}
}

// AC1: an mtime ref yields one session from the mtime; parse never panics on garbage and counts records unknown.
func TestParseMtimeOnly(t *testing.T) {
	n := 1772366400000.0
	fs := &adapters.FileState{}
	evs := New().Parse(adapters.SourceRef{AdapterID: ID, Path: "/tmp/nowhere/sess-abc", Kind: "mtime", SessionHint: "sess-abc"}, nil, &adapters.ParseCtx{Now: n, MtimeMs: n - 5000, FileState: fs})
	if len(evs) != 1 || evs[0].Ts != n-5000 || evs[0].Type != "session" || evs[0].Key != "agy:sess-abc:mtime" {
		t.Fatalf("events %+v", evs)
	}
	evs = New().Parse(adapters.SourceRef{AdapterID: ID, Path: "/nowhere/x.db-wal", Kind: "jsonl"}, []adapters.Record{{Raw: []byte(`{}`)}, {Raw: []byte(`7`)}}, &adapters.ParseCtx{Now: n, FileState: fs})
	if fs.Unknown != 2 || evs[0].SessionID != "x" {
		t.Fatalf("unknown %d events %+v", fs.Unknown, evs)
	}
}

func TestDecodeUTF8LikeNode(t *testing.T) {
	cases := map[string]string{
		"ok":                 "ok",
		"a\xffb":             "a\ufffdb",
		"\xe2\x82":           "\ufffd",
		"\xe2\x82x":          "\ufffdx",
		"\xf0\x9f\x98":       "\ufffd",
		"\xed\xa0\x80":       "\ufffd\ufffd\ufffd",
		"\xc0\xaf":           "\ufffd\ufffd",
		"\xf4\x90\x80\x80":   "\ufffd\ufffd\ufffd\ufffd",
		"\xe0\x80\x80":       "\ufffd\ufffd\ufffd",
		"x\xf0\x9f\x98\x80y": "x\U0001F600y",
	}
	for in, want := range cases {
		if got := decodeUTF8([]byte(in)); got != want {
			t.Errorf("%q: got %q want %q", in, got, want)
		}
	}
}
