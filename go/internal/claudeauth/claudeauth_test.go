package claudeauth

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"kulis/internal/credentials"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/livelimits"
	knet "kulis/internal/net"
)

const T0 = 1_800_000_000_000.0
const MIN = 60_000.0

// Sentinel tokens, built at run time.
func sent(kind, n string) string { return strings.Join([]string{kind, "sentinel", n}, "-") }

var (
	OLD_AT  = sent("OLD-ACCESS", "a1")
	OLD_RT  = sent("OLD-REFRESH", "r1")
	NEW_AT  = sent("NEW-ACCESS", "a2")
	NEW_RT  = sent("NEW-REFRESH", "r2")
	CLI_AT  = sent("CLI-ACCESS", "a3")
	CLI_RT  = sent("CLI-REFRESH", "r3")
	SECRETS = []string{OLD_AT, OLD_RT, NEW_AT, NEW_RT, CLI_AT, CLI_RT, "sentinel"}
	SCOPES  = []any{"user:inference", "user:profile", "user:sessions:claude_code"}
)

func scopeStr() string {
	var s []string
	for _, x := range SCOPES {
		s = append(s, x.(string))
	}
	return strings.Join(s, " ")
}

// doc is a stored document with every field the CLI keeps, plus an unrelated top-level key that must survive.
func doc(o map[string]any, extraTop map[string]any) map[string]any {
	c := map[string]any{
		"accessToken": OLD_AT, "refreshToken": OLD_RT, "expiresAt": T0 - 99*3_600_000, "scopes": SCOPES,
		"subscriptionType": "max", "rateLimitTier": "default_claude_max_20x", "accountUuid": "acc-uuid-1", "organizationUuid": "org-uuid-1",
		"subscriptionTypeSource": "oauth", "someFutureField": map[string]any{"nested": []any{1.0, 2.0, 3.0}},
	}
	for k, v := range o {
		if v == nil {
			delete(c, k)
		} else {
			c[k] = v
		}
	}
	d := map[string]any{"claudeAiOauth": c, "mcpOAuth": map[string]any{"server-x": map[string]any{"kept": true}}}
	for k, v := range extraTop {
		d[k] = v
	}
	return d
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

func generic(s string) map[string]any {
	var m map[string]any
	json.Unmarshal([]byte(s), &m)
	return m
}

// keychain is a fake macOS Keychain: Exec answers `find-generic-password -w`, Spawn emulates `security -i`.
type keychain struct {
	mu         sync.Mutex
	text       string
	reads      int
	execCalls  [][]string
	spawns     [][]string
	lines      []string
	writeExit  int
	applyWrite bool
	onRead     func(n int, k *keychain)
	spawnPanic bool
}

func newKeychain(initial map[string]any) *keychain {
	return &keychain{text: js(initial), applyWrite: true}
}

func (k *keychain) exec(name string, args []string, timeoutMs, maxBuffer int) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.execCalls = append(k.execCalls, append([]string{name}, args...))
	k.reads++
	if k.onRead != nil {
		k.onRead(k.reads, k)
	}
	return k.text, nil
}

var lineRe = regexp.MustCompile(`-X "([0-9a-f]+)"\n$`)

func (k *keychain) spawn(name string, args []string, stdin []byte) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.spawnPanic {
		panic("spawn failed " + NEW_AT + " " + NEW_RT)
	}
	k.spawns = append(k.spawns, append([]string{name}, args...))
	if args[0] == "add-generic-password" {
		if stdin != nil {
			panic("argv path must not use stdin")
		}
		if k.writeExit == 0 && k.applyWrite {
			b, _ := hex.DecodeString(args[len(args)-1])
			k.text = string(b)
		}
		return k.writeExit == 0
	}
	k.lines = append(k.lines, string(stdin))
	if m := lineRe.FindStringSubmatch(string(stdin)); k.writeExit == 0 && k.applyWrite && m != nil {
		b, _ := hex.DecodeString(m[1])
		k.text = string(b)
	}
	return k.writeExit == 0
}

func (k *keychain) doc() map[string]any { k.mu.Lock(); defer k.mu.Unlock(); return generic(k.text) }

func (k *keychain) set(d map[string]any) { k.mu.Lock(); k.text = js(d); k.mu.Unlock() }

type post struct {
	url     string
	method  string
	headers http.Header
	body    map[string]any
}

type tokenResp struct {
	status  int
	body    any
	headers map[string]string
	fail    bool
}

// fakeNet is the real net.FetchJSON with an injected Doer.
type fakeNet struct {
	mu     sync.Mutex
	posts  []post
	gets   []post
	token  func(n int) tokenResp
	onPost func(n int)
}

func tokenBody(o map[string]any) map[string]any {
	b := map[string]any{"token_type": "Bearer", "access_token": NEW_AT, "refresh_token": NEW_RT, "expires_in": 28_800.0, "refresh_token_expires_in": 2_592_000.0, "scope": scopeStr()}
	for k, v := range o {
		if v == nil {
			delete(b, k)
		} else {
			b[k] = v
		}
	}
	return b
}

func newNet() *fakeNet {
	return &fakeNet{token: func(int) tokenResp { return tokenResp{status: 200, body: tokenBody(nil)} }}
}

func (n *fakeNet) Do(req *http.Request) (*http.Response, error) {
	if req.Method == http.MethodPost {
		b, _ := io.ReadAll(req.Body)
		n.mu.Lock()
		n.posts = append(n.posts, post{req.URL.String(), req.Method, req.Header.Clone(), generic(string(b))})
		cnt := len(n.posts)
		n.mu.Unlock()
		if n.onPost != nil {
			n.onPost(cnt)
		}
		r := n.token(cnt)
		if r.fail {
			return nil, errors.New("down " + OLD_RT)
		}
		var body string
		if s, ok := r.body.(string); ok {
			body = s
		} else {
			body = js(r.body)
		}
		h := http.Header{"Content-Type": {"application/json"}}
		for k, v := range r.headers {
			h.Set(k, v)
		}
		return &http.Response{StatusCode: r.status, Header: h, Body: io.NopCloser(strings.NewReader(body))}, nil
	}
	n.mu.Lock()
	n.gets = append(n.gets, post{url: req.URL.String(), method: req.Method, headers: req.Header.Clone()})
	n.mu.Unlock()
	body := js(map[string]any{"five_hour": map[string]any{"utilization": 41.0, "resets_at": "2027-01-15T09:00:00.000Z"}})
	return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func (n *fakeNet) fetch(u string, o knet.Options) knet.Result {
	o.Doer = n
	return knet.FetchJSON(u, o)
}

type rigT struct {
	t     float64
	k     *keychain
	n     *fakeNet
	store *credentials.Store
	auth  *Auth
}

type rigOpts struct {
	stored  map[string]any
	noRef   bool
	token   func(n int) tokenResp
	onPost  func(n int)
	user    string
	keyMods func(k *keychain)
}

func rig(o rigOpts) *rigT {
	if o.stored == nil {
		o.stored = doc(nil, nil)
	}
	if o.user == "" {
		o.user = "demo.user"
	}
	r := &rigT{t: T0, k: newKeychain(o.stored), n: newNet()}
	if o.token != nil {
		r.n.token = o.token
	}
	r.n.onPost = o.onPost
	r.store = credentials.NewClaudeCredentialStore(credentials.Options{Platform: "darwin", Exec: r.k.exec, Spawn: r.k.spawn, User: o.user, Home: "/nonexistent-home"})
	r.auth = New(Options{Now: func() float64 { return r.t }, Store: r.store, Fetch: r.n.fetch, Refresh: !o.noRef})
	return r
}

func noSecrets(t *testing.T, v any, label string) {
	t.Helper()
	s := js(v)
	for _, x := range SECRETS {
		if strings.Contains(s, x) {
			t.Fatalf("%s leaks %s", label, x)
		}
	}
}

func tok(tk *credentials.Token) string {
	if tk == nil {
		return "<nil>"
	}
	e := "null"
	if tk.ExpiresAt != nil {
		e = strconv.FormatFloat(*tk.ExpiresAt, 'f', -1, 64)
	}
	return tk.Token + "@" + e
}

func at(token string, exp float64) string { return token + "@" + strconv.FormatFloat(exp, 'f', -1, 64) }

func status(a *Auth) string { return js(a.Status()) }

// ---------------------------------------------------------------- happy paths

func TestValidTokenNoPost(t *testing.T) {
	r := rig(rigOpts{stored: doc(map[string]any{"expiresAt": T0 + 3_600_000}, nil)})
	if got := tok(r.auth.GetToken()); got != at(OLD_AT, T0+3_600_000) {
		t.Fatal(got)
	}
	if len(r.n.posts) != 0 || len(r.k.spawns) != 0 {
		t.Fatal()
	}
	if !reflect.DeepEqual(r.auth.Status(), map[string]any{"enabled": true, "source": "keychain", "tokenState": "valid", "lastRefreshAt": nil}) {
		t.Fatal(status(r.auth))
	}
}

func expectedDoc(before map[string]any, rte bool) map[string]any {
	e := generic(js(before))
	o := e["claudeAiOauth"].(map[string]any)
	o["accessToken"], o["refreshToken"], o["expiresAt"], o["scopes"] = NEW_AT, NEW_RT, T0+28_800_000, SCOPES
	if rte {
		o["refreshTokenExpiresAt"] = T0 + 2_592_000_000
	}
	return e
}

func TestExpiredRefreshes(t *testing.T) {
	r := rig(rigOpts{})
	before := r.k.doc()
	var a, b *credentials.Token
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); a = r.auth.GetToken() }()
	go func() { defer wg.Done(); b = r.auth.GetToken() }()
	wg.Wait()
	if tok(a) != at(NEW_AT, T0+28_800_000) || tok(b) != tok(a) {
		t.Fatal(tok(a), tok(b))
	}
	if len(r.n.posts) != 1 {
		t.Fatal("exactly one POST", len(r.n.posts))
	}
	p := r.n.posts[0]
	if p.url != TokenURL || TokenURL != "https://platform.claude.com/v1/oauth/token" || p.method != "POST" || p.headers.Get("Content-Type") != "application/json" || p.headers.Get("Authorization") != "" {
		t.Fatal(p)
	}
	if !reflect.DeepEqual(p.body, map[string]any{"grant_type": "refresh_token", "refresh_token": OLD_RT, "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e", "scope": scopeStr()}) {
		t.Fatal(p.body)
	}
	if len(r.k.spawns) != 1 || !reflect.DeepEqual(r.k.spawns[0], []string{"/usr/bin/security", "-i"}) {
		t.Fatal(r.k.spawns)
	}
	m := regexp.MustCompile(`^add-generic-password -U -a "demo\.user" -s "Claude Code-credentials" -X "([0-9a-f]+)"\n$`).FindStringSubmatch(r.k.lines[0])
	if m == nil {
		t.Fatal("stdin line form")
	}
	raw, _ := hex.DecodeString(m[1])
	if !reflect.DeepEqual(generic(string(raw)), expectedDoc(before, true)) {
		t.Fatal(string(raw))
	}
	for _, argv := range append(append([][]string{}, r.k.execCalls...), r.k.spawns...) {
		noSecrets(t, argv, "argv")
	}
	if !reflect.DeepEqual(r.auth.Status(), map[string]any{"enabled": true, "source": "keychain", "tokenState": "refreshed", "lastRefreshAt": T0}) {
		t.Fatal(status(r.auth))
	}
	r.t += 10 * MIN
	if tok(r.auth.GetToken()) != at(NEW_AT, T0+28_800_000) || len(r.n.posts) != 1 || len(r.k.spawns) != 1 || r.auth.Status()["tokenState"] != "refreshed" {
		t.Fatal()
	}
}

func TestRefreshAhead(t *testing.T) {
	soon := rig(rigOpts{stored: doc(map[string]any{"expiresAt": T0 + RefreshAheadMs - 1}, nil)})
	if soon.auth.GetToken().Token != NEW_AT || len(soon.n.posts) != 1 {
		t.Fatal()
	}
	later := rig(rigOpts{stored: doc(map[string]any{"expiresAt": T0 + RefreshAheadMs + 1000}, nil)})
	if later.auth.GetToken().Token != OLD_AT || len(later.n.posts) != 0 {
		t.Fatal()
	}
}

func TestNoRefreshTokenInResponse(t *testing.T) {
	r := rig(rigOpts{token: func(int) tokenResp {
		return tokenResp{status: 200, body: map[string]any{"access_token": NEW_AT, "expires_in": 3600.0}}
	}})
	if r.auth.GetToken().Token != NEW_AT {
		t.Fatal()
	}
	o := r.k.doc()["claudeAiOauth"].(map[string]any)
	if o["refreshToken"] != OLD_RT || o["expiresAt"] != T0+3_600_000 || o["refreshTokenExpiresAt"] != nil || !reflect.DeepEqual(o["scopes"], SCOPES) {
		t.Fatal(o)
	}
	if _, has := o["refreshTokenExpiresAt"]; has {
		t.Fatal("invented")
	}
}

// ---------------------------------------------------------------- races

func TestCLIRefreshedBeforePost(t *testing.T) {
	r := rig(rigOpts{})
	r.k.onRead = func(n int, k *keychain) {
		if n == 2 {
			k.text = js(doc(map[string]any{"accessToken": CLI_AT, "refreshToken": CLI_RT, "expiresAt": T0 + 8*3_600_000}, nil))
		}
	}
	if got := tok(r.auth.GetToken()); got != at(CLI_AT, T0+8*3_600_000) {
		t.Fatal(got)
	}
	if len(r.n.posts) != 0 || len(r.k.spawns) != 0 || r.auth.Status()["tokenState"] != "valid" {
		t.Fatal()
	}
}

func TestCompareAndSwap(t *testing.T) {
	var r *rigT
	r = rig(rigOpts{onPost: func(int) {
		r.k.set(doc(map[string]any{"accessToken": CLI_AT, "refreshToken": CLI_RT, "expiresAt": T0 + 8*3_600_000}, nil))
	}})
	got := tok(r.auth.GetToken())
	if len(r.n.posts) != 1 || len(r.k.spawns) != 0 {
		t.Fatal("never overwrite a concurrent refresh")
	}
	if got != at(CLI_AT, T0+8*3_600_000) || r.k.doc()["claudeAiOauth"].(map[string]any)["refreshToken"] != CLI_RT {
		t.Fatal(got)
	}
	noSecrets(t, r.auth.Status(), "status")
}

// ---------------------------------------------------------------- failures

func TestInvalidGrant(t *testing.T) {
	for _, code := range []int{400, 401} {
		r := rig(rigOpts{token: func(int) tokenResp {
			return tokenResp{status: code, body: map[string]any{"error": "invalid_grant", "error_description": "bad " + OLD_RT}}
		}})
		if r.auth.GetToken() != nil || len(r.n.posts) != 1 {
			t.Fatal()
		}
		st := r.auth.Status()
		if st["tokenState"] != "refresh_failed" || st["reason"] != "invalid_grant" {
			t.Fatal(st)
		}
		noSecrets(t, st, "status")
		for _, dt := range []float64{MIN, 2 * 3_600_000, 7 * 3_600_000, 48 * 3_600_000} {
			r.t = T0 + dt
			if r.auth.GetToken() != nil {
				t.Fatal()
			}
		}
		if len(r.n.posts) != 1 || len(r.k.spawns) != 0 {
			t.Fatal(code, "no further attempts with the same refresh token")
		}
		r.k.set(doc(map[string]any{"refreshToken": CLI_RT}, nil))
		r.auth.GetToken()
		if len(r.n.posts) != 2 || r.n.posts[1].body["refresh_token"] != CLI_RT {
			t.Fatal()
		}
	}
}

func TestSoftBackoff(t *testing.T) {
	mode := "503"
	r := rig(rigOpts{token: func(int) tokenResp {
		switch mode {
		case "net":
			return tokenResp{fail: true}
		case "429":
			return tokenResp{status: 429, body: "{}", headers: map[string]string{"retry-after": strconv.Itoa(3 * 3600)}}
		}
		c, _ := strconv.Atoi(mode)
		return tokenResp{status: c, body: "{}"}
	}})
	if r.auth.GetToken() != nil || len(r.n.posts) != 1 || r.auth.Status()["tokenState"] != "refresh_failed" || r.auth.Status()["reason"] != "backoff" {
		t.Fatal(status(r.auth))
	}
	atT := func(dt float64) int { r.t = T0 + dt; r.auth.GetToken(); return len(r.n.posts) }
	check := func(got, want int) {
		t.Helper()
		if got != want {
			t.Fatal(got, want)
		}
	}
	check(atT(BackoffStartMs-1), 1)
	mode = "net"
	check(atT(BackoffStartMs), 2)
	check(atT(BackoffStartMs+60*MIN-1), 2)
	mode = "429"
	check(atT(BackoffStartMs+60*MIN), 3)
	t3 := BackoffStartMs + 60*MIN
	check(atT(t3+3*3_600_000-1), 3)
	mode = "500"
	check(atT(t3+3*3_600_000), 4)
	tt := t3 + 3*3_600_000
	check(atT(tt+240*MIN), 5)
	tt += 240 * MIN
	check(atT(tt+BackoffMaxMs-1), 5)
	check(atT(tt+BackoffMaxMs), 6)
	if len(r.k.spawns) != 0 {
		t.Fatal()
	}
	noSecrets(t, r.auth.Status(), "status")
}

func TestWriteFailureRetry(t *testing.T) {
	r := rig(rigOpts{})
	r.k.writeExit = 1
	if got := tok(r.auth.GetToken()); got != at(NEW_AT, T0+28_800_000) {
		t.Fatal(got)
	}
	st := r.auth.Status()
	if st["tokenState"] != "write_failed" || st["warning"] != WriteWarning || !regexp.MustCompile(`could not be updated.*run /login`).MatchString(WriteWarning) {
		t.Fatal(st)
	}
	noSecrets(t, st, "status")
	if r.k.doc()["claudeAiOauth"].(map[string]any)["accessToken"] != OLD_AT {
		t.Fatal("store unchanged")
	}
	r.t = T0 + WriteRetryStartMs - 1
	if r.auth.GetToken().Token != NEW_AT || len(r.k.spawns) != 1 || len(r.n.posts) != 1 {
		t.Fatal()
	}
	r.t = T0 + WriteRetryStartMs
	if r.auth.GetToken().Token != NEW_AT || len(r.k.spawns) != 2 {
		t.Fatal()
	}
	r.t = T0 + WriteRetryStartMs + 2*WriteRetryStartMs - 1
	r.auth.GetToken()
	if len(r.k.spawns) != 2 {
		t.Fatal()
	}
	r.k.writeExit = 0
	r.t = T0 + 3*WriteRetryStartMs
	if r.auth.GetToken().Token != NEW_AT || len(r.k.spawns) != 3 {
		t.Fatal()
	}
	o := r.k.doc()["claudeAiOauth"].(map[string]any)
	if o["accessToken"] != NEW_AT || o["refreshToken"] != NEW_RT {
		t.Fatal(o)
	}
	if !reflect.DeepEqual(r.auth.Status(), map[string]any{"enabled": true, "source": "keychain", "tokenState": "refreshed", "lastRefreshAt": T0}) || len(r.n.posts) != 1 {
		t.Fatal(status(r.auth))
	}
}

func TestWriteNotReadBack(t *testing.T) {
	r := rig(rigOpts{})
	r.k.applyWrite = false
	if r.auth.GetToken().Token != NEW_AT || r.auth.Status()["tokenState"] != "write_failed" || r.auth.Status()["warning"] != WriteWarning {
		t.Fatal(status(r.auth))
	}
}

func TestMemoryLoginDroppedOnStoreChange(t *testing.T) {
	r := rig(rigOpts{})
	r.k.writeExit = 1
	r.auth.GetToken()
	r.k.set(doc(map[string]any{"accessToken": CLI_AT, "refreshToken": CLI_RT, "expiresAt": T0 + 8*3_600_000}, nil))
	r.t += MIN
	if r.auth.GetToken().Token != CLI_AT {
		t.Fatal()
	}
	st := r.auth.Status()
	if st["tokenState"] != "valid" {
		t.Fatal(st)
	}
	if _, has := st["warning"]; has {
		t.Fatal(st)
	}
}

func TestWriteFailureNoSecret(t *testing.T) {
	r := rig(rigOpts{})
	r.k.spawnPanic = true
	d := credentials.ParseDoc(js(doc(map[string]any{"accessToken": NEW_AT}, nil)))
	if r.store.Write("keychain", d) {
		t.Fatal()
	}
	a := New(Options{Now: func() float64 { return T0 }, Store: r.store, Fetch: r.n.fetch, Refresh: true})
	if a.GetToken().Token != NEW_AT {
		t.Fatal()
	}
	noSecrets(t, a.Status(), "status")
}

// ---------------------------------------------------------------- refusals

func TestRefusals(t *testing.T) {
	exp := rig(rigOpts{stored: doc(map[string]any{"refreshTokenExpiresAt": T0 - 1}, nil)})
	if exp.auth.GetToken() != nil || len(exp.n.posts) != 0 || exp.auth.Status()["tokenState"] != "expired" || exp.auth.Status()["reason"] != "refresh_token_expired" {
		t.Fatal(status(exp.auth))
	}
	none := rig(rigOpts{stored: doc(map[string]any{"refreshToken": nil}, nil)})
	if none.auth.GetToken() != nil || len(none.n.posts) != 0 || none.auth.Status()["reason"] != "no_refresh_token" {
		t.Fatal(status(none.auth))
	}
	future := rig(rigOpts{stored: doc(map[string]any{"refreshTokenExpiresAt": T0 + 1000}, nil)})
	if future.auth.GetToken().Token != NEW_AT {
		t.Fatal()
	}
}

func TestSwitchedOff(t *testing.T) {
	r := rig(rigOpts{noRef: true})
	if r.auth.GetToken() != nil || len(r.n.posts) != 0 || len(r.k.spawns) != 0 {
		t.Fatal()
	}
	if !reflect.DeepEqual(r.auth.Status(), map[string]any{"enabled": false, "source": "keychain", "tokenState": "expired", "lastRefreshAt": nil, "reason": "disabled"}) {
		t.Fatal(status(r.auth))
	}
	// no store at all (demo): off, nothing read
	d := New(Options{Refresh: true, Fetch: r.n.fetch})
	if d.GetToken() != nil || !reflect.DeepEqual(d.Status(), map[string]any{"enabled": false, "source": nil, "tokenState": nil, "lastRefreshAt": nil}) {
		t.Fatal(status(d))
	}
}

func bigMcp() map[string]any {
	servers := map[string]any{}
	for i := 0; i < 20; i++ {
		s := strconv.Itoa(i)
		servers["mcp-server-"+s+"|"+strings.Repeat("h", 8)+s] = map[string]any{
			"serverName": "mcp-server-" + s, "serverUrl": "https://mcp" + s + ".example.invalid/sse", "clientId": "client-" + s,
			"expiresAt": 1_700_000_000_000.0 + float64(i), "scope": "read write", "discoveryState": map[string]any{"authorizationServerUrl": "https://auth" + s + ".example.invalid"},
			"accessToken": "mcp-access-" + s + "-sentinel", "refreshToken": "mcp-refresh-" + s + "-sentinel",
		}
	}
	return servers
}

func TestLargeLoginArgvPath(t *testing.T) {
	stored := doc(nil, map[string]any{"mcpOAuth": bigMcp()})
	storedText := js(stored)
	if len(storedText) <= 6500 || len(storedText) >= 9000 {
		t.Fatal(len(storedText))
	}
	r := rig(rigOpts{stored: stored})
	if got := tok(r.auth.GetToken()); got != at(NEW_AT, T0+28_800_000) || len(r.n.posts) != 1 || len(r.k.spawns) != 1 {
		t.Fatal(got)
	}
	argv := r.k.spawns[0]
	if argv[0] != "/usr/bin/security" || len(argv) != 9 || !reflect.DeepEqual(argv[1:8], []string{"add-generic-password", "-U", "-a", "demo.user", "-s", "Claude Code-credentials", "-X"}) {
		t.Fatal(argv[:8])
	}
	if len(r.k.lines) != 0 {
		t.Fatal("nothing written to stdin on the argv path")
	}
	raw, _ := hex.DecodeString(argv[8])
	// mcpOAuth preserved byte-for-byte
	wantMcp := js(stored["mcpOAuth"])
	if !bytes.Contains(raw, []byte(`"mcpOAuth":`+wantMcp)) {
		t.Fatal("mcpOAuth changed")
	}
	if !reflect.DeepEqual(generic(string(raw)), expectedDoc(stored, true)) {
		t.Fatal()
	}
	if !reflect.DeepEqual(r.auth.Status(), map[string]any{"enabled": true, "source": "keychain", "tokenState": "refreshed", "lastRefreshAt": T0}) {
		t.Fatal(status(r.auth))
	}
}

func TestHugeLoginRefused(t *testing.T) {
	small := rig(rigOpts{})
	small.auth.GetToken()
	if !reflect.DeepEqual(small.k.spawns[0], []string{"/usr/bin/security", "-i"}) {
		t.Fatal()
	}
	huge := rig(rigOpts{stored: doc(nil, map[string]any{"padding": strings.Repeat("x", 256*1024)})})
	if huge.auth.GetToken() != nil || len(huge.n.posts) != 0 || huge.auth.Status()["reason"] != "too_large" {
		t.Fatal(status(huge.auth))
	}
}

// ---------------------------------------------------------------- file store (non-darwin)

func TestFileStoreRefresh(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes")
	}
	home, _ := filepath.EvalSymlinks(t.TempDir())
	dir := filepath.Join(home, ".claude")
	os.Mkdir(dir, 0o700)
	file := filepath.Join(dir, ".credentials.json")
	before := doc(nil, nil)
	os.WriteFile(file, []byte(js(before)), 0o600)
	os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"keep":1}`), 0o644)
	n := newNet()
	store := credentials.NewClaudeCredentialStore(credentials.Options{Platform: "linux", Home: home})
	a := New(Options{Now: func() float64 { return T0 }, Store: store, Fetch: n.fetch, Refresh: true})
	if a.GetToken().Token != NEW_AT || len(n.posts) != 1 {
		t.Fatal(status(a))
	}
	b, _ := os.ReadFile(file)
	if !reflect.DeepEqual(generic(string(b)), expectedDoc(before, true)) {
		t.Fatal(string(b))
	}
	if st, _ := os.Stat(file); st.Mode().Perm() != 0o600 {
		t.Fatal(st.Mode())
	}
	ents, _ := os.ReadDir(dir)
	var names []string
	for _, e := range ents {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	if !reflect.DeepEqual(names, []string{".credentials.json", "settings.json"}) {
		t.Fatal(names)
	}
	if !reflect.DeepEqual(a.Status(), map[string]any{"enabled": true, "source": "file", "tokenState": "refreshed", "lastRefreshAt": T0}) {
		t.Fatal(status(a))
	}
}

// ---------------------------------------------------------------- live-limits wiring

func TestLiveLimitsUsesRefreshedToken(t *testing.T) {
	r := rig(rigOpts{})
	var readings int
	ll := livelimits.New(livelimits.Options{Now: func() float64 { return r.t }, Fetch: r.n.fetch,
		Tokens: map[string]livelimits.TokenReader{"claude": r.auth.GetToken}, OnReading: func(string, event.LiveReading, float64) { readings++ }})
	ll.Poll("claude")
	if len(r.n.posts) != 1 || len(r.n.gets) != 1 || r.n.gets[0].url != livelimits.ClaudeUsageURL || r.n.gets[0].headers.Get("Authorization") != "Bearer "+NEW_AT {
		t.Fatal(r.n.gets)
	}
	if readings != 1 || ll.Status()["claude"].(map[string]any)["state"] != "ok" {
		t.Fatal(ll.Status())
	}
	noSecrets(t, ll.Status(), "live status")
}

// R91-03: refreshing an unsaved held login whose response omits refresh_token keeps that token's own expiry.
func TestR91_03(t *testing.T) {
	a4 := sent("NEW-ACCESS", "a4")
	r := rig(rigOpts{token: func(n int) tokenResp {
		if n == 1 {
			return tokenResp{status: 200, body: tokenBody(nil)}
		}
		return tokenResp{status: 200, body: map[string]any{"access_token": a4, "expires_in": 28_800.0}}
	}})
	r.k.writeExit = 1
	if r.auth.GetToken().Token != NEW_AT {
		t.Fatal()
	}
	r.t = T0 + 28_800_000 + MIN
	if r.auth.GetToken().Token != a4 || len(r.n.posts) != 2 {
		t.Fatal(status(r.auth))
	}
	r.k.writeExit = 0
	r.t += BackoffMaxMs
	r.auth.GetToken()
	o := r.k.doc()["claudeAiOauth"].(map[string]any)
	if o["refreshToken"] != NEW_RT || o["refreshTokenExpiresAt"] != T0+2_592_000_000 {
		t.Fatal(o)
	}
}

// ---------------------------------------------------------------- pure helpers

func TestParseTokenResponse(t *testing.T) {
	ok := ParseTokenResponse(map[string]any{"access_token": "acc-12345678", "expires_in": 10.0, "scope": "  a  b\tc "}, "ref-12345678", 1000)
	if ok == nil || ok.RefreshToken != "ref-12345678" || *ok.ExpiresAt != 11000 || ok.RefreshTokenExpiresAt != nil || !reflect.DeepEqual(ok.Scopes, []string{"a", "b", "c"}) {
		t.Fatal(ok)
	}
	for _, bad := range []any{nil, "x", map[string]any{}, map[string]any{"access_token": "short", "expires_in": 10.0},
		map[string]any{"access_token": "acc 12345678", "expires_in": 10.0}, map[string]any{"access_token": "acc-12345678", "expires_in": 0.0},
		map[string]any{"access_token": "acc-12345678", "expires_in": "10"}, map[string]any{"access_token": "acc-12345678", "expires_in": 10.0, "refresh_token": 5.0}} {
		if ParseTokenResponse(bad, "ref-12345678", 0) != nil {
			t.Fatal(bad)
		}
	}
	if ParseTokenResponse(map[string]any{"access_token": "acc-12345678", "expires_in": 10.0}, "", 0) != nil {
		t.Fatal("no usable refresh token")
	}
}

// R90-03: a rotated refresh token without an expiry drops the old refreshTokenExpiresAt.
func TestR90_03Merge(t *testing.T) {
	d := credentials.ParseDoc(`{"claudeAiOauth":{"accessToken":"a","refreshToken":"r1","expiresAt":1,"refreshTokenExpiresAt":2000000000000,"keep":1},"other":2}`)
	rotated := MergeCredentials(d, credentials.OauthFields{AccessToken: "b", RefreshToken: "r2", ExpiresAt: jsx.Ptr[float64](5)})
	if rotated.Text() != `{"claudeAiOauth":{"accessToken":"b","refreshToken":"r2","expiresAt":5,"keep":1},"other":2}` {
		t.Fatal(rotated.Text())
	}
	same := MergeCredentials(d, credentials.OauthFields{AccessToken: "b", RefreshToken: "r1", ExpiresAt: jsx.Ptr[float64](5)})
	if same.Text() != `{"claudeAiOauth":{"accessToken":"b","refreshToken":"r1","expiresAt":5,"refreshTokenExpiresAt":2000000000000,"keep":1},"other":2}` {
		t.Fatal(same.Text())
	}
	if d.Text() != `{"claudeAiOauth":{"accessToken":"a","refreshToken":"r1","expiresAt":1,"refreshTokenExpiresAt":2000000000000,"keep":1},"other":2}` {
		t.Fatal("input mutated")
	}
	if MergeCredentials(nil, credentials.OauthFields{AccessToken: "b", RefreshToken: "r", ExpiresAt: jsx.Ptr[float64](1), Scopes: []string{"x"}}).Text() != `{"claudeAiOauth":{"accessToken":"b","refreshToken":"r","expiresAt":1,"scopes":["x"]}}` {
		t.Fatal()
	}
}

// ---------------------------------------------------------------- bug-hunt regressions (generic stores)

type fnStore struct {
	read  func() *credentials.Record
	write func(source string, d *credentials.Doc) bool
	fits  bool
}

func (s *fnStore) Read() *credentials.Record                    { return s.read() }
func (s *fnStore) Write(src string, d *credentials.Doc) bool    { return s.write(src, d) }
func (s *fnStore) FitsWrite(string, *credentials.Doc, int) bool { return true }
func (s *fnStore) CanWrite(string) bool                         { return true }

const T = 1_800_000_000_000.0

func kcDoc(at, rt string, exp float64) *credentials.Doc {
	return credentials.ParseDoc(js(map[string]any{"claudeAiOauth": map[string]any{"accessToken": at, "refreshToken": rt, "expiresAt": exp}}))
}

var stale = kcDoc("ancient-ZZZZZZZZ", "refresh-Z-99999999", T-9e8)

func okRefresh(string, knet.Options) knet.Result {
	return knet.Result{OK: true, Status: 200, JSON: map[string]any{"access_token": "newaccess-BBBBBBBB", "refresh_token": "refresh-B-56785678", "expires_in": 3600.0}}
}

func rec(src string, d *credentials.Doc) *credentials.Record {
	return &credentials.Record{Source: src, Doc: d}
}

func TestR5_03a(t *testing.T) {
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	n := 0
	s := &fnStore{read: func() *credentials.Record {
		n++
		if n == 3 {
			return rec("file", stale)
		}
		return rec("keychain", kc)
	}, write: func(string, *credentials.Doc) bool { return true }}
	a := New(Options{Now: func() float64 { return T }, Store: s, Fetch: okRefresh, Refresh: true})
	if r := a.GetToken(); r == nil || r.Token != "newaccess-BBBBBBBB" {
		t.Fatal(tok(r))
	}
}

func TestR5_03b(t *testing.T) {
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	blip := false
	var posted []any
	s := &fnStore{read: func() *credentials.Record {
		if blip {
			return rec("file", stale)
		}
		return rec("keychain", kc)
	}, write: func(string, *credentials.Doc) bool { return false }}
	fetch := func(u string, o knet.Options) knet.Result {
		posted = append(posted, o.JSON.(map[string]any)["refresh_token"])
		return okRefresh(u, o)
	}
	a := New(Options{Now: func() float64 { return T }, Store: s, Fetch: fetch, Refresh: true})
	for i, b := range []bool{false, true, false} {
		blip = b
		if r := a.GetToken(); r == nil || r.Token != "newaccess-BBBBBBBB" {
			t.Fatal(i, tok(r))
		}
	}
	for _, p := range posted {
		if p == "refresh-Z-99999999" {
			t.Fatal("the stale file token is never posted")
		}
	}
}

func TestR6_04(t *testing.T) {
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	tm := T
	locked := false
	var posted []any
	n := 0
	counting := true
	s := &fnStore{read: func() *credentials.Record {
		if counting {
			n++
			if n == 3 {
				locked = true
			}
		}
		if locked {
			return rec("file", stale)
		}
		return rec("keychain", kc)
	}, write: func(src string, _ *credentials.Doc) bool { return src == "file" || !locked }}
	fetch := func(u string, o knet.Options) knet.Result {
		posted = append(posted, o.JSON.(map[string]any)["refresh_token"])
		c := strconv.Itoa(len(posted))
		return knet.Result{OK: true, Status: 200, JSON: map[string]any{"access_token": "acc-" + c + "-BBBBBBBB", "refresh_token": "refresh-" + c + "-B5678567", "expires_in": 3 * 3600.0}}
	}
	a := New(Options{Now: func() float64 { return tm }, Store: s, Fetch: fetch, Refresh: true})
	if r := a.GetToken(); r == nil || r.Token != "acc-1-BBBBBBBB" {
		t.Fatal(tok(r))
	}
	counting = false
	tm = T + 61*60e3
	if r := a.GetToken(); r == nil || r.Token != "acc-1-BBBBBBBB" {
		t.Fatal("memory login still served", tok(r))
	}
	for _, p := range posted {
		if p == "refresh-Z-99999999" {
			t.Fatal()
		}
	}
	if a.Status()["warning"] == nil {
		t.Fatal("the write-back warning stays visible")
	}
}

func TestR7_05(t *testing.T) {
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	tm := T
	locked := false
	n := 0
	fileDoc := kcDoc("ancient-ZZZZZZZZ", "refresh-Z-99999999", T-9e8)
	s := &fnStore{read: func() *credentials.Record {
		n++
		if n == 3 {
			locked = true
		}
		if locked {
			return rec("file", fileDoc)
		}
		return rec("keychain", kc)
	}, write: func(src string, _ *credentials.Doc) bool { return src == "file" || !locked }}
	fetch := func(string, knet.Options) knet.Result {
		return knet.Result{OK: true, Status: 200, JSON: map[string]any{"access_token": "acc-1-BBBBBBBB", "refresh_token": "refresh-1-B5678567", "expires_in": 3 * 3600.0}}
	}
	a := New(Options{Now: func() float64 { return tm }, Store: s, Fetch: fetch, Refresh: true})
	if a.GetToken().Token != "acc-1-BBBBBBBB" {
		t.Fatal()
	}
	tm = T + 4*3600e3
	fileDoc = kcDoc("fresh-CCCCCCCCCCCC", "refresh-C-11112222", tm+8*3600e3)
	if r := a.GetToken(); r == nil || r.Token != "fresh-CCCCCCCCCCCC" {
		t.Fatal(tok(r), status(a))
	}
}

// R13-03: a refresh backoff set before a clock step back does not block refreshes for the size of the step.
func TestR13_03(t *testing.T) {
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	tm := T + 30*86400e3
	fail := true
	calls := 0
	s := &fnStore{read: func() *credentials.Record { return rec("keychain", kc) }, write: func(string, *credentials.Doc) bool { return true }}
	fetch := func(u string, o knet.Options) knet.Result {
		calls++
		if fail {
			return knet.Result{Status: 503, Kind: "http"}
		}
		return okRefresh(u, o)
	}
	a := New(Options{Now: func() float64 { return tm }, Store: s, Fetch: fetch, Refresh: true})
	a.GetToken()
	if calls != 1 {
		t.Fatal()
	}
	fail = false
	tm = T + 60e3
	if r := a.GetToken(); calls != 2 || r == nil || r.Token != "newaccess-BBBBBBBB" {
		t.Fatal(calls, tok(r))
	}
}

// R26-02: a file answer at the CAS read (Keychain blip) does not drop the rotated refresh token.
func TestR26_02(t *testing.T) {
	HH := 3600e3
	kc := credentials.ParseDoc(js(map[string]any{"claudeAiOauth": map[string]any{"accessToken": "kc-access-0000", "refreshToken": "kc-refresh-RT0", "expiresAt": T - 240*HH, "scopes": []any{"user:inference"}}}))
	file := kcDoc("file-access-000", "file-refresh-OLD", T-48*HH)
	reads := 0
	s := &fnStore{read: func() *credentials.Record {
		reads++
		if reads == 3 {
			return rec("file", file)
		}
		return rec("keychain", kc)
	}, write: func(string, *credentials.Doc) bool { return false }}
	used := map[any]bool{}
	fetch := func(u string, o knet.Options) knet.Result {
		rt := o.JSON.(map[string]any)["refresh_token"]
		if used[rt] {
			return knet.Result{Kind: "http", Status: 400}
		}
		used[rt] = true
		return knet.Result{OK: true, Status: 200, JSON: map[string]any{"access_token": "new-access-111", "refresh_token": "kc-refresh-RT1", "expires_in": 28800.0}}
	}
	a := New(Options{Now: func() float64 { return T }, Store: s, Fetch: fetch, Refresh: true})
	for i := 0; i < 2; i++ {
		if r := a.GetToken(); r == nil || r.Token != "new-access-111" {
			t.Fatal(i, tok(r))
		}
	}
	if a.Status()["reason"] == "invalid_grant" {
		t.Fatal()
	}
}

// R27-03: a held file login is not dropped (nor the warning cleared) when the Keychain answers later.
func TestR27_03(t *testing.T) {
	HH := 3600e3
	tm := T
	kc := kcDoc("kc-access-0000", "kc-refresh-KRT", tm-72*HH)
	file := kcDoc("file-access-000", "file-refresh-RT0", tm-HH)
	reads := 0
	unlocked := false
	s := &fnStore{read: func() *credentials.Record {
		reads++
		if reads >= 3 {
			unlocked = true
		}
		if unlocked {
			return rec("keychain", kc)
		}
		return rec("file", file)
	}, write: func(string, *credentials.Doc) bool { return true }}
	var used []string
	fetch := func(u string, o knet.Options) knet.Result {
		rt := o.JSON.(map[string]any)["refresh_token"].(string)
		for _, x := range used {
			if x == rt {
				return knet.Result{Kind: "http", Status: 400}
			}
		}
		used = append(used, rt)
		return knet.Result{OK: true, Status: 200, JSON: map[string]any{"access_token": "new-access-" + rt, "refresh_token": rt + "-rotated", "expires_in": 28800.0}}
	}
	a := New(Options{Now: func() float64 { return tm }, Store: s, Fetch: fetch, Refresh: true})
	a.GetToken()
	tm += 60_000
	if r := a.GetToken(); r == nil || r.Token != "new-access-file-refresh-RT0" {
		t.Fatal(tok(r))
	}
	if a.Status()["warning"] == nil {
		t.Fatal("the user is still told the file login was not saved")
	}
	if !reflect.DeepEqual(used, []string{"file-refresh-RT0"}) {
		t.Fatal(used)
	}
}

func TestNeverPanics(t *testing.T) {
	boom := &fnStore{read: func() *credentials.Record { panic("x") }, write: func(string, *credentials.Doc) bool { panic("y") }}
	a := New(Options{Store: boom, Fetch: func(string, knet.Options) knet.Result { panic("z") }, Refresh: true, Now: func() float64 { return T }})
	if a.GetToken() != nil {
		t.Fatal()
	}
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	b := New(Options{Store: &fnStore{read: func() *credentials.Record { return rec("keychain", kc) }, write: func(string, *credentials.Doc) bool { panic("y") }},
		Fetch: func(string, knet.Options) knet.Result { panic("z") }, Refresh: true, Now: func() float64 { return T }})
	if b.GetToken() != nil || b.Status()["reason"] != "backoff" {
		t.Fatal(status(b))
	}
}

// Quitting while the refresh POST runs: the server has rotated the refresh token, so Close must wait until the new
// login is stored, and no refresh may start afterwards.
func TestCloseWaitsForTheRunningRefresh(t *testing.T) {
	posted, answer := make(chan struct{}), make(chan struct{})
	r := rig(rigOpts{onPost: func(int) { close(posted); <-answer }})
	go r.auth.GetToken()
	<-posted
	go func() { time.Sleep(50 * time.Millisecond); close(answer) }()
	r.auth.Close(10 * time.Second)
	if c := r.k.doc()["claudeAiOauth"].(map[string]any); c["refreshToken"] != NEW_RT {
		t.Fatal("the rotated login was not stored when Close returned")
	}
	r.k.set(doc(nil, nil))
	r.auth.GetToken()
	if len(r.n.posts) != 1 {
		t.Fatalf("%d refreshes, want none after Close", len(r.n.posts)-1)
	}
}

func TestCloseIsBounded(t *testing.T) {
	posted, answer := make(chan struct{}), make(chan struct{})
	r := rig(rigOpts{onPost: func(int) { close(posted); <-answer }})
	go r.auth.GetToken()
	<-posted
	defer close(answer)
	start := time.Now()
	r.auth.Close(30 * time.Millisecond)
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("Close took %v", d)
	}
}

// R101-C5: a renewed login that could not be written is held in memory only, and its next write may be hours away. Quitting
// must try once more: the old refresh token in the store no longer works.
func TestCloseWritesTheHeldLogin(t *testing.T) {
	r := rig(rigOpts{})
	r.k.writeExit = 1
	r.auth.GetToken()
	r.k.writeExit = 0
	r.auth.Close(10 * time.Second)
	if c := r.k.doc()["claudeAiOauth"].(map[string]any); c["refreshToken"] != NEW_RT || c["accessToken"] != NEW_AT {
		t.Error("the renewed login is lost")
	}
	if len(r.n.posts) != 1 {
		t.Errorf("%d refreshes, want 1", len(r.n.posts))
	}

	// A login the CLI stored meanwhile is newer and stays.
	r = rig(rigOpts{})
	r.k.writeExit = 1
	r.auth.GetToken()
	r.k.writeExit = 0
	r.k.set(doc(map[string]any{"accessToken": sent("cli", "a"), "refreshToken": sent("cli", "r")}, nil))
	r.auth.Close(10 * time.Second)
	if c := r.k.doc()["claudeAiOauth"].(map[string]any); c["refreshToken"] != sent("cli", "r") {
		t.Error("the login of the CLI was overwritten")
	}

	// A store that does not answer must not hold up the exit.
	gate := make(chan struct{})
	defer close(gate)
	reads := 0
	kc := kcDoc("oldaccess-AAAAAAAA", "refresh-A-12341234", T-1000)
	a := New(Options{Store: &fnStore{read: func() *credentials.Record {
		if reads++; reads > 4 {
			<-gate
		}
		return rec("keychain", kc)
	}, write: func(string, *credentials.Doc) bool { return false }}, Fetch: okRefresh, Refresh: true, Now: func() float64 { return T }})
	a.GetToken()
	if reads > 4 {
		t.Fatalf("%d reads", reads)
	}
	reads = 4
	start := time.Now()
	a.Close(30 * time.Millisecond)
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("Close took %v", d)
	}
}
