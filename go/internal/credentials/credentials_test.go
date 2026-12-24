package credentials

import (
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"kulis/internal/harness"
	"kulis/internal/safe"
)

const NOW = 1_800_000_000_000.0

var home = "/home/demo"

func j(p ...string) string { return filepath.Join(append([]string{absHome(home)}, p...)...) }

func b64(v any) string {
	b, _ := json.Marshal(v)
	return base64.RawURLEncoding.EncodeToString(b)
}

func jwt(payload any) string {
	p, ok := payload.(string)
	if !ok {
		p = b64(payload)
	}
	return b64(map[string]any{"alg": "none"}) + "." + p + ".sig"
}

type execCall struct {
	name      string
	args      []string
	timeout   int
	maxBuffer int
}

func execOk(text string, calls *[]execCall) ExecFunc {
	return func(name string, args []string, timeoutMs, maxBuffer int) (string, error) {
		*calls = append(*calls, execCall{name, args, timeoutMs, maxBuffer})
		return text, nil
	}
}

func execFail(calls *[]execCall) ExecFunc {
	return func(name string, args []string, timeoutMs, maxBuffer int) (string, error) {
		*calls = append(*calls, execCall{name, args, timeoutMs, maxBuffer})
		return "", errors.New("security: item not found")
	}
}

func claudeJSON(o map[string]any) string {
	c := map[string]any{"accessToken": "tok-claude", "refreshToken": "ref-x", "expiresAt": NOW + 3_600_000}
	for k, v := range o {
		if v == nil {
			delete(c, k)
		} else {
			c[k] = v
		}
	}
	b, _ := json.Marshal(map[string]any{"claudeAiOauth": c})
	return string(b)
}

type fakeFS struct {
	files  map[string]string
	reads  []string
	guards [][2]string
}

func (f *fakeFS) readFile(p string) (string, error) {
	f.reads = append(f.reads, p)
	v, ok := f.files[p]
	if !ok {
		return "", os.ErrNotExist
	}
	return v, nil
}

func (f *fakeFS) guard(id, p string, _ harness.Env) error {
	f.guards = append(f.guards, [2]string{id, p})
	return nil
}

func nowF() float64 { return NOW }

// writeInPlaceForTest is the in-place writer on ~/.claude/.credentials.json under home (same path and guard).
func writeInPlaceForTest(home, text string) bool {
	file := credentialsFile(home)
	if safe.AssertClaudeCredentialsWritable(file, home) != nil {
		return false
	}
	st, err := os.Lstat(file)
	if err != nil {
		return false
	}
	return writeInPlace(file, text, st)
}

// ReadClaudeToken is readClaudeToken(o): the Claude Code OAuth access token, nil when missing, unusable or expired
// (expiresAt <= now + 30 s). Never panics.
func ReadClaudeToken(o Options) (tok *Token) {
	defer func() {
		if recover() != nil {
			tok = nil
		}
	}()
	t := o.now()
	rec := ReadClaudeCredentials(o)
	if rec == nil {
		return nil
	}
	f := ClaudeOauthFields(rec.Doc)
	if f == nil {
		return nil
	}
	if f.ExpiresAt != nil && *f.ExpiresAt <= t+skewMs {
		return nil
	}
	return &Token{Token: f.AccessToken, ExpiresAt: f.ExpiresAt}
}

func TestDarwinKeychainRead(t *testing.T) {
	var calls []execCall
	f := &fakeFS{files: map[string]string{}}
	r := ReadClaudeToken(Options{Platform: "darwin", Exec: execOk(claudeJSON(nil), &calls), ReadFile: f.readFile, Guard: f.guard, Home: home, Now: nowF})
	if r == nil || r.Token != "tok-claude" || *r.ExpiresAt != NOW+3_600_000 {
		t.Fatal(r)
	}
	if len(calls) != 1 || calls[0].name != "/usr/bin/security" || !reflect.DeepEqual(calls[0].args, []string{"find-generic-password", "-s", "Claude Code-credentials", "-w"}) || calls[0].timeout != 3000 || calls[0].maxBuffer != 256*1024*2+1024 {
		t.Fatal(calls)
	}
	if len(f.reads) != 0 {
		t.Fatal("file read")
	}
}

func TestDarwinFallbackToFile(t *testing.T) {
	var calls []execCall
	f := &fakeFS{files: map[string]string{j(".claude", ".credentials.json"): claudeJSON(map[string]any{"accessToken": "tok-file"})}}
	r := ReadClaudeToken(Options{Platform: "darwin", Exec: execFail(&calls), ReadFile: f.readFile, Guard: f.guard, Home: home, Now: nowF})
	if len(calls) != 1 || r == nil || r.Token != "tok-file" {
		t.Fatal(r)
	}
	if f.guards[0] != [2]string{"claude-credentials", j(".claude", ".credentials.json")} || !reflect.DeepEqual(f.reads, []string{j(".claude", ".credentials.json")}) {
		t.Fatal(f.guards, f.reads)
	}
}

func TestOtherPlatformsReadFile(t *testing.T) {
	for _, p := range []string{"linux", "windows"} {
		var calls []execCall
		f := &fakeFS{files: map[string]string{j(".claude", ".credentials.json"): claudeJSON(map[string]any{"accessToken": "tok-file"})}}
		r := ReadClaudeToken(Options{Platform: p, Exec: execOk(claudeJSON(nil), &calls), ReadFile: f.readFile, Guard: f.guard, Home: home, Now: nowF})
		if len(calls) != 0 || r == nil || r.Token != "tok-file" || f.guards[0][0] != "claude-credentials" {
			t.Fatal(p, r)
		}
	}
}

func TestReadClaudeTokenNulls(t *testing.T) {
	run := func(text string, guard func(string, string, harness.Env) error) *Token {
		if guard == nil {
			guard = func(string, string, harness.Env) error { return nil }
		}
		var calls []execCall
		return ReadClaudeToken(Options{Platform: "linux", Exec: execFail(&calls), ReadFile: func(string) (string, error) { return text, nil }, Guard: guard, Home: home, Now: nowF})
	}
	for _, c := range []string{
		claudeJSON(map[string]any{"expiresAt": NOW + 30_000}), claudeJSON(map[string]any{"expiresAt": NOW}), claudeJSON(map[string]any{"expiresAt": NOW - 1}),
		"{not json", "", `{"claudeAiOauth":{"expiresAt":1}}`, `{"claudeAiOauth":{"accessToken":"","expiresAt":9e15}}`, "{}", "null",
	} {
		if run(c, nil) != nil {
			t.Fatal(c)
		}
	}
	if run(claudeJSON(map[string]any{"expiresAt": NOW + 30_001}), nil) == nil {
		t.Fatal("30_001")
	}
	if run(claudeJSON(nil), func(string, string, harness.Env) error { return errors.New("denied") }) != nil {
		t.Fatal("denied")
	}
	// a Keychain payload that is bad json
	var calls []execCall
	f := &fakeFS{files: map[string]string{}}
	if ReadClaudeToken(Options{Platform: "darwin", Exec: execOk("garbage", &calls), ReadFile: f.readFile, Guard: f.guard, Home: home, Now: nowF}) != nil {
		t.Fatal("garbage")
	}
	// every dependency panics
	boom := func() { panic("boom") }
	if ReadClaudeToken(Options{Platform: "darwin", Exec: func(string, []string, int, int) (string, error) { boom(); return "", nil },
		ReadFile: func(string) (string, error) { boom(); return "", nil }, Guard: func(string, string, harness.Env) error { boom(); return nil }, Home: home,
		Now: func() float64 { boom(); return 0 }}) != nil {
		t.Fatal("boom")
	}
}

func TestJwtExpMs(t *testing.T) {
	if v := JwtExpMs(jwt(map[string]any{"exp": 1_900_000_000})); v == nil || *v != 1_900_000_000_000 {
		t.Fatal(v)
	}
	for _, tk := range []string{"", "abc", "a.b", "a.!!!.c", jwt("bm90anNvbg"), jwt(map[string]any{}), jwt(map[string]any{"exp": "soon"}), jwt(map[string]any{"exp": nil})} {
		if JwtExpMs(tk) != nil {
			t.Fatal(tk)
		}
	}
}

func TestReadCodexToken(t *testing.T) {
	exp := float64(int64((NOW + 3_600_000) / 1000))
	auth := map[string]any{"tokens": map[string]any{"access_token": jwt(map[string]any{"exp": exp}), "account_id": "acct-123", "refresh_token": "r"}}
	ab, _ := json.Marshal(auth)
	f := &fakeFS{files: map[string]string{j(".codex", "auth.json"): string(ab)}}
	r := ReadCodexToken(Options{ReadFile: f.readFile, Guard: f.guard, Home: home, Now: nowF})
	if r == nil || r.Token != auth["tokens"].(map[string]any)["access_token"] || r.AccountID != "acct-123" || *r.ExpiresAt != exp*1000 {
		t.Fatal(r)
	}
	if f.guards[0] != [2]string{"codex-auth", j(".codex", "auth.json")} {
		t.Fatal(f.guards)
	}
	ab, _ = json.Marshal(map[string]any{"tokens": map[string]any{"access_token": jwt(map[string]any{"exp": exp})}})
	f = &fakeFS{files: map[string]string{j(".codex", "auth.json"): string(ab)}}
	if r := ReadCodexToken(Options{ReadFile: f.readFile, Guard: f.guard, Home: home, Now: nowF}); r == nil || r.AccountID != "" {
		t.Fatal(r)
	}
	run := func(text string, o Options) *Token {
		if o.ReadFile == nil {
			o.ReadFile = func(string) (string, error) { return text, nil }
		}
		if o.Guard == nil {
			o.Guard = func(string, string, harness.Env) error { return nil }
		}
		o.Home, o.Now = home, nowF
		return ReadCodexToken(o)
	}
	expTok := func(ms float64) string { return jwt(map[string]any{"exp": float64(int64(ms / 1000))}) }
	js := func(v any) string { b, _ := json.Marshal(v); return string(b) }
	for _, c := range []string{
		js(map[string]any{"tokens": map[string]any{"access_token": expTok(NOW - 1000)}}),
		js(map[string]any{"tokens": map[string]any{"access_token": expTok(NOW)}}),
		js(map[string]any{"tokens": map[string]any{"access_token": "not-a-jwt"}}),
		js(map[string]any{"tokens": map[string]any{"access_token": jwt(map[string]any{})}}),
		js(map[string]any{"tokens": map[string]any{}}), "{bad", "",
	} {
		if run(c, Options{}) != nil {
			t.Fatal(c)
		}
	}
	good := js(map[string]any{"tokens": map[string]any{"access_token": expTok(NOW + 9e6)}})
	if run(good, Options{Guard: func(string, string, harness.Env) error { return errors.New("denied") }}) != nil ||
		run(good, Options{ReadFile: func(string) (string, error) { return "", errors.New("EACCES") }}) != nil {
		t.Fatal()
	}
	if run(good, Options{}) == nil {
		t.Fatal("good")
	}
}

func TestTokenNeverPrints(t *testing.T) {
	tk := Token{Token: "tok-claude-secret", AccountID: "acct"}
	b, _ := json.Marshal(tk)
	for _, s := range []string{string(b), tk.String(), tk.GoString()} {
		if strings.Contains(s, "secret") {
			t.Fatal(s)
		}
	}
}

// R26-03: a Keychain document a write accepts (over 64 KiB) can be read back.
func TestR26_03LargeKeychainDoc(t *testing.T) {
	doc, _ := json.Marshal(map[string]any{"claudeAiOauth": map[string]any{"accessToken": "kc-tok-12345678"}, "mcpOAuth": map[string]any{"pad": strings.Repeat("x", 70_000)}})
	ex := func(name string, args []string, timeoutMs, maxBuffer int) (string, error) {
		if len(doc)+1 > maxBuffer {
			return "", errors.New("maxBuffer exceeded")
		}
		return string(doc) + "\n", nil
	}
	r := ReadClaudeCredentials(Options{Platform: "darwin", Exec: ex, ReadFile: func(string) (string, error) { return "", nil }, Guard: func(string, string, harness.Env) error { return nil }, Home: "/nonexistent"})
	if r == nil || r.Source != "keychain" || r.Doc == nil {
		t.Fatal(r)
	}
}

func realTemp(t *testing.T) string {
	d := t.TempDir()
	r, err := filepath.EvalSymlinks(d)
	if err != nil {
		return d
	}
	return r
}

// R56-03: a FIFO at the credentials path is refused instead of blocking forever.
func TestR56_03Fifo(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no FIFOs")
	}
	h := realTemp(t)
	os.Mkdir(filepath.Join(h, ".claude"), 0o700)
	if err := exec.Command("mkfifo", filepath.Join(h, ".claude", ".credentials.json")).Run(); err != nil {
		t.Skip("mkfifo unavailable")
	}
	done := make(chan *Record, 1)
	go func() { done <- ReadClaudeCredentials(Options{Platform: "linux", Home: h}) }()
	select {
	case r := <-done:
		if r != nil {
			t.Fatal(r)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("HUNG")
	}
}

// R56-04/R57-01: a stale temp is retried atomically; the in-place writer is all-or-nothing; canWrite gates refresh.
func TestR56_04FileWrites(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX")
	}
	h := realTemp(t)
	os.Mkdir(filepath.Join(h, ".claude"), 0o700)
	file := filepath.Join(h, ".claude", ".credentials.json")
	os.WriteFile(file, []byte(`{"claudeAiOauth":{"refreshToken":"old"}}`), 0o600)
	stale := filepath.Join(h, ".claude", ".credentials.json.kulis-"+strconv.Itoa(os.Getpid())+".tmp")
	os.WriteFile(stale, []byte("stale"), 0o600)
	if !WriteClaudeCredentials("file", ParseDoc(`{"claudeAiOauth":{"refreshToken":"new"}}`), Options{Home: h}) {
		t.Fatal("write")
	}
	b, _ := os.ReadFile(file)
	if !strings.Contains(string(b), `"new"`) {
		t.Fatal(string(b))
	}
	if _, err := os.Stat(stale); err == nil {
		t.Fatal("stale temp left")
	}
	if st, _ := os.Stat(file); st.Mode().Perm() != 0o600 {
		t.Fatal(st.Mode())
	}
	if !writeInPlaceForTest(h, `{"claudeAiOauth":{"refreshToken":"inplace"}}`) {
		t.Fatal("in place")
	}
	b, _ = os.ReadFile(file)
	if string(b) != `{"claudeAiOauth":{"refreshToken":"inplace"}}` {
		t.Fatal(string(b))
	}
	store := NewClaudeCredentialStore(Options{Platform: "linux", Home: h})
	if !store.FitsWrite("file", NewDoc(), 0) || !store.CanWrite("file") {
		t.Fatal("fits/can")
	}
	os.Remove(file)
	os.Mkdir(file, 0o700)
	if store.CanWrite("file") {
		t.Fatal("a directory cannot be rewritten")
	}
	if !store.FitsWrite("file", NewDoc(), 0) {
		t.Fatal("size check is separate")
	}
}

func TestFileStoreGuards(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX")
	}
	h := realTemp(t)
	dir := filepath.Join(h, ".claude")
	os.Mkdir(dir, 0o700)
	file := filepath.Join(dir, ".credentials.json")
	os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"keep":1}`), 0o644)
	store := NewClaudeCredentialStore(Options{Platform: "linux", Home: h})
	if store.Write("file", nil) {
		t.Fatal("nil doc")
	}
	os.Symlink(filepath.Join(dir, "settings.json"), file)
	if store.Write("file", ParseDoc(`{"a":1}`)) {
		t.Fatal("symlink")
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "settings.json")); string(b) != `{"keep":1}` {
		t.Fatal(string(b))
	}
	os.Remove(file)
	if store.Write("file", ParseDoc(`{"a":1}`)) {
		t.Fatal("absent file created")
	}
	if _, err := os.Stat(file); err == nil {
		t.Fatal("created")
	}
}

func TestSecurityLineAndArgv(t *testing.T) {
	if MaxSecurityLine != 4032 {
		t.Fatal()
	}
	prefix := `add-generic-password -U -a "demo" -s "Claude Code-credentials" -X "`
	fit := strings.Repeat("y", (MaxSecurityLine-len(prefix)-2)/2)
	if l := len(SecurityWriteLine(fit, "demo")); l < MaxSecurityLine-1 || l > MaxSecurityLine {
		t.Fatal(l)
	}
	if SecurityWriteLine(fit+"y", "demo") != "" {
		t.Fatal("too long")
	}
	if SecurityWriteLine("{}", "demo") != `add-generic-password -U -a "demo" -s "Claude Code-credentials" -X "7b7d"`+"\n" {
		t.Fatal(SecurityWriteLine("{}", "demo"))
	}
	if !reflect.DeepEqual(SecurityWriteArgv("{}", "bad user"), []string{"add-generic-password", "-U", "-a", "claude-code-user", "-s", "Claude Code-credentials", "-X", "7b7d"}) {
		t.Fatal()
	}
	if KeychainAccount(`bad user"; rm`) != "claude-code-user" || KeychainAccount("") != "claude-code-user" || KeychainAccount("demo.user-1_x") != "demo.user-1_x" {
		t.Fatal()
	}
}

func TestKeychainWriteForms(t *testing.T) {
	type spawnCall struct {
		name  string
		args  []string
		stdin []byte
	}
	var calls []spawnCall
	sp := func(name string, args []string, stdin []byte) bool {
		calls = append(calls, spawnCall{name, args, stdin})
		return true
	}
	small := ParseDoc(`{"claudeAiOauth":{"accessToken":"x"}}`)
	if !WriteClaudeCredentials("keychain", small, Options{Spawn: sp, User: "demo.user"}) {
		t.Fatal()
	}
	if calls[0].name != "/usr/bin/security" || !reflect.DeepEqual(calls[0].args, []string{"-i"}) || calls[0].stdin == nil {
		t.Fatal(calls[0])
	}
	hx := strings.TrimSuffix(strings.TrimPrefix(string(calls[0].stdin), `add-generic-password -U -a "demo.user" -s "Claude Code-credentials" -X "`), "\"\n")
	if b, _ := hex.DecodeString(hx); string(b) != small.Text() {
		t.Fatal(string(b))
	}
	big := ParseDoc(`{"pad":"` + strings.Repeat("z", 5000) + `"}`)
	if !WriteClaudeCredentials("keychain", big, Options{Spawn: sp, User: "demo.user"}) {
		t.Fatal()
	}
	if len(calls[1].args) != 8 || calls[1].stdin != nil || calls[1].args[0] != "add-generic-password" {
		t.Fatal(calls[1].args[:7])
	}
	if WriteClaudeCredentials("keychain", small, Options{Spawn: func(string, []string, []byte) bool { panic("spawn failed") }}) {
		t.Fatal("panic must be false")
	}
	if WriteClaudeCredentials("nope", small, Options{Spawn: sp}) {
		t.Fatal()
	}
}

func TestDocKeepsOrder(t *testing.T) {
	d := ParseDoc(`{"z":1, "claudeAiOauth":{"b":2,"a":"<x>"}, "m":{"k":[1, 2]}}`)
	o := d.Object("claudeAiOauth")
	o.SetValue("a", "<y>")
	o.SetValue("c", 3)
	d.Set("claudeAiOauth", []byte(o.Text()))
	if d.Text() != `{"z":1,"claudeAiOauth":{"b":2,"a":"<y>","c":3},"m":{"k":[1,2]}}` {
		t.Fatal(d.Text())
	}
	o.Delete("b")
	if o.Text() != `{"a":"<y>","c":3}` {
		t.Fatal(o.Text())
	}
	for _, bad := range []string{"", "null", "[]", "1", "{", `{"a":1} x`} {
		if ParseDoc(bad) != nil {
			t.Fatal(bad)
		}
	}
}

func TestClaudeOauthFields(t *testing.T) {
	f := ClaudeOauthFields(ParseDoc(`{"claudeAiOauth":{"accessToken":"acc-12345678","refreshToken":"ref-12345678","expiresAt":1800000000,"refreshTokenExpiresAt":"x","scopes":["a:b","c"]}}`))
	if f == nil || f.AccessToken != "acc-12345678" || f.RefreshToken != "ref-12345678" || *f.ExpiresAt != 1_800_000_000_000 || f.RefreshTokenExpiresAt != nil || !reflect.DeepEqual(f.Scopes, []string{"a:b", "c"}) {
		t.Fatal(f)
	}
	if ClaudeOauthFields(ParseDoc(`{"claudeAiOauth":{"accessToken":"acc-12345678","expiresAt":"soon"}}`)) != nil {
		t.Fatal("bad expiry")
	}
	if f := ClaudeOauthFields(ParseDoc(`{"claudeAiOauth":{"accessToken":"acc-12345678","scopes":["ok","has space"]}}`)); f == nil || f.Scopes != nil || f.ExpiresAt != nil {
		t.Fatal(f)
	}
}

// ---------------------------------------------------------------- OpenCode Go key

func makeDB(t *testing.T, h string, rows []map[string]any) string {
	dir := filepath.Join(h, ".omp", "agent")
	os.MkdirAll(dir, 0o700)
	p := filepath.Join(dir, "agent.db")
	db, err := sql.Open("sqlite", p)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL,
    data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, identity_key TEXT DEFAULT NULL, created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0, salt TEXT DEFAULT NULL)`); err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		get := func(k string, def any) any {
			if v, ok := r[k]; ok {
				return v
			}
			return def
		}
		if _, err := db.Exec(`INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, updated_at) VALUES (?,?,?,?,?)`,
			get("provider", "opencode-go"), get("type", "api_key"), r["data"], get("disabled", nil), get("updated", 0)); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func keyData(k string) string {
	b, _ := json.Marshal(map[string]any{"key": k, "source": "test"})
	return string(b)
}

func TestOpencodeGoKeyNewestWins(t *testing.T) {
	h := realTemp(t)
	makeDB(t, h, []map[string]any{
		{"data": keyData("old-key-aaaaaaaa"), "updated": 100},
		{"data": keyData("newest-but-disabled-x"), "updated": 300, "disabled": "revoked"},
		{"data": keyData("newer-key-bbbbbbbb"), "updated": 200},
		{"provider": "anthropic", "data": keyData("other-provider-key"), "updated": 999},
		{"type": "oauth", "data": keyData("oauth-row-key-zzzz"), "updated": 998},
	})
	if r := ReadOpencodeGoKey(Options{Home: h}); r == nil || r.Token != "newer-key-bbbbbbbb" {
		t.Fatal(r)
	}
}

func TestOpencodeGoKeyNulls(t *testing.T) {
	h := realTemp(t)
	if ReadOpencodeGoKey(Options{Home: h}) != nil {
		t.Fatal("no db")
	}
	makeDB(t, h, []map[string]any{{"data": "{not json", "updated": 5}, {"data": keyData("valid-but-older-key"), "updated": 1}})
	if ReadOpencodeGoKey(Options{Home: h}) != nil {
		t.Fatal("malformed newest row")
	}
	for _, data := range []string{`{"key":"short"}`, `{"key":"has space inside key"}`, `["k"]`, `{"token":"xxxxxxxxxxxx"}`, "null"} {
		h := realTemp(t)
		makeDB(t, h, []map[string]any{{"data": data, "updated": 1}})
		if ReadOpencodeGoKey(Options{Home: h}) != nil {
			t.Fatal(data)
		}
	}
	h2 := realTemp(t)
	makeDB(t, h2, nil)
	if ReadOpencodeGoKey(Options{Home: h2}) != nil {
		t.Fatal("empty")
	}
}

type spyDB struct {
	inner  DB
	sqls   *[]string
	closed *int
	panics bool
}

func (s spyDB) QueryOne(q string) (any, error) {
	*s.sqls = append(*s.sqls, q)
	if s.panics {
		panic("boom")
	}
	return s.inner.QueryOne(q)
}

func (s spyDB) Close() error {
	*s.closed++
	if s.inner != nil {
		return s.inner.Close()
	}
	return nil
}

func TestOpencodeGoKeyFixedSQLAndClose(t *testing.T) {
	h := realTemp(t)
	file := makeDB(t, h, []map[string]any{{"data": keyData("the-real-key-123"), "updated": 1}})
	var opened, sqls []string
	closed := 0
	open := func(p string) (DB, error) {
		opened = append(opened, p)
		d, err := openReadOnlyDB(p)
		return spyDB{inner: d, sqls: &sqls, closed: &closed}, err
	}
	if r := ReadOpencodeGoKey(Options{Home: h, OpenDB: open}); r == nil || r.Token != "the-real-key-123" {
		t.Fatal(r)
	}
	if !reflect.DeepEqual(opened, []string{file}) || !reflect.DeepEqual(sqls, []string{OpencodeGoSQL}) || closed != 1 {
		t.Fatal(opened, sqls, closed)
	}
	closed2 := 0
	bad := func(string) (DB, error) { return spyDB{sqls: &sqls, closed: &closed2, panics: true}, nil }
	if ReadOpencodeGoKey(Options{Home: h, OpenDB: bad}) != nil || closed2 != 1 {
		t.Fatal(closed2)
	}
	// the read-only open never writes: a write through it fails
	d, _ := openReadOnlyDB(file)
	defer d.Close()
	if _, err := d.(*sqlDB).db.Exec(`DELETE FROM auth_credentials`); err == nil {
		t.Fatal("read-only open accepted a write")
	}
}

func TestOpencodeGoKeyGuard(t *testing.T) {
	h := realTemp(t)
	elsewhere := realTemp(t)
	real := makeDB(t, elsewhere, []map[string]any{{"data": keyData("linked-key-123456"), "updated": 1}})
	os.MkdirAll(filepath.Join(h, ".omp", "agent"), 0o700)
	if err := os.Symlink(real, filepath.Join(h, ".omp", "agent", "agent.db")); err == nil {
		if ReadOpencodeGoKey(Options{Home: h}) != nil {
			t.Fatal("symlink followed")
		}
	}
	env := harness.Env{Home: "/home/demo"}
	if safe.AssertReadable("omp-auth-db", "/home/demo/.omp/agent/agent.db", env) != nil {
		t.Fatal("allowed path")
	}
	for _, p := range []string{"/home/demo/.omp/agent/agent.db-wal", "/home/demo/.omp/agent/agent.db.bak", "/home/demo/.omp/agent/sessions/x.jsonl",
		"/home/demo/.omp/agent.db", "/home/demo/.codex/auth.json", "/etc/passwd", "", "/home/demo/.claude/.credentials.json"} {
		if safe.AssertReadable("omp-auth-db", p, env) == nil {
			t.Fatal(p)
		}
	}
	if safe.GuardTable("auth_credentials", "omp") == nil {
		t.Fatal("adapters must not reach the credentials table")
	}
}
