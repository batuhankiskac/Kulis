package app

import (
	"encoding/base64"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/setupstatus"
)

// Regression tests for bug-hunt round 97, network features and setup status (see .bughunt/ledger.md).

// fakeNet answers every network feature from memory; nothing leaves the process.
type fakeNet struct {
	mu     sync.Mutex
	hits   map[string]int
	answer func(r *http.Request, body string) (int, http.Header, string)
}

func (f *fakeNet) Do(r *http.Request) (*http.Response, error) {
	body := ""
	if r.Body != nil {
		b, _ := io.ReadAll(r.Body)
		body = string(b)
	}
	f.mu.Lock()
	if f.hits == nil {
		f.hits = map[string]int{}
	}
	f.hits[r.URL.Host]++
	f.mu.Unlock()
	code, h, text := f.answer(r, body)
	if h == nil {
		h = http.Header{}
	}
	return &http.Response{StatusCode: code, Header: h, Body: io.NopCloser(strings.NewReader(text)), ContentLength: -1}, nil
}

func (f *fakeNet) count(host string) int { f.mu.Lock(); defer f.mu.Unlock(); return f.hits[host] }

// R97-D1. Usage that arrived unpriced waits for the price catalogue. When its session turned out to be hidden meanwhile, the
// later re-price must not put it back into the statistics.
func TestRepriceLeavesPurgedSessionsOut(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".config", "kulis")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "hidden.json"), []byte(`{"projects":["secretproj"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KULIS_RELEASES_URL", "")
	fake := &fakeNet{answer: func(r *http.Request, _ string) (int, http.Header, string) {
		if r.URL.Host == "openrouter.ai" {
			return 200, nil, `{"data":[{"id":"acme/zz-model","pricing":{"prompt":"0.001","completion":"0.001"}}]}`
		}
		return 500, nil, ""
	}}
	t.Setenv("KULIS_LIVE_LIMITS", "0") // prices only; never the login of whoever runs the test (macOS Keychain)
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NetDoer: fake, History: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	now := jsx.NowMs()
	usage := func(sid string) event.Event {
		return event.Event{Key: sid + ":u", Harness: "claude", SessionID: sid, Ts: now - 1000, Type: "usage", Model: "zz-model", Provider: "acme",
			Tokens: &event.Tokens{In: 1000, Out: 0}}
	}
	a.ingestLocked([]event.Event{
		{Key: "open:s", Harness: "claude", SessionID: "open", Ts: now - 2000, Type: "session", Cwd: "/w/fine"},
		{Key: "hid:s", Harness: "claude", SessionID: "hid", ParentSessionID: "hid-p", Ts: now - 2000, Type: "session"},
		usage("open"), usage("hid")})
	a.ingestLocked([]event.Event{{Key: "hid-p:s", Harness: "claude", SessionID: "hid-p", Ts: now - 1500, Type: "session", Cwd: "/w/secretproj"}})
	a.lw.netBusy.Lock() // the first tick has ended
	a.extrasTick()
	a.lw.netBusy.Unlock()
	if fake.count("openrouter.ai") != 1 {
		t.Fatalf("catalogue fetched %d times", fake.count("openrouter.ai"))
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	rows := jsonStr(a.stats.Compare("today", jsx.NowMs()))
	if !strings.Contains(rows, `"apiEquivalentUsd":1,`) && !strings.Contains(rows, `"apiEquivalentUsd":1}`) {
		t.Errorf("want only the open session's cost: %s", rows)
	}
	if a.costs.Has("hid") {
		t.Error("cost of the hidden session is back")
	}
}

type stuckFS struct {
	setupstatus.FS
	gate chan struct{}
}

func (s stuckFS) Stat(n string) (fs.FileInfo, error) { <-s.gate; return nil, fs.ErrNotExist }

// R97-D2. A PATH folder on a dead network share blocks stat for minutes. The dashboard must keep answering meanwhile.
func TestStuckSetupReadDoesNotStallRequests(t *testing.T) {
	real, gate := setupstatus.OSFS, make(chan struct{})
	a, err := Start(Options{Home: t.TempDir(), RepoRoot: repoRoot(t), NoNetwork: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	setFS := func(f setupstatus.FS) { // only while no read runs
		for {
			a.setupMu.Lock()
			if a.setupRun == nil {
				setupstatus.OSFS = f
				a.setupMu.Unlock()
				return
			}
			a.setupMu.Unlock()
			time.Sleep(time.Millisecond)
		}
	}
	setFS(stuckFS{real, gate})
	defer func() {
		a.Close()
		setFS(real)
	}()
	defer close(gate)
	c := http.Client{Timeout: 3 * time.Second}
	time.Sleep(2100 * time.Millisecond) // the first result is older than what /api/health accepts
	for _, p := range []string{"/api/health", "/api/setup", "/api/snapshot"} {
		res, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d%s", a.Port(), p))
		if err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if !strings.Contains(string(b), "Skills plugin") {
			t.Errorf("%s: the last known setup rows are missing: %.200s", p, b)
		}
	}
}

// The network features end to end over a fake transport, polled while requests run and while the app closes: no token
// in any answer, a renewed login stored with every other key kept, failures shown as such.
func TestNetworkFeaturesOverFakeTransport(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("the login would come from the Keychain of whoever runs the test")
	}
	home, err := filepath.EvalSymlinks(t.TempDir()) // the credentials guard refuses 8.3 names like a symlink
	if err != nil {
		t.Fatal(err)
	}
	put := func(rel, text string) {
		p := filepath.Join(home, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	now := jsx.NowMs()
	put(".claude/.credentials.json", fmt.Sprintf(`{"other":{"n":12345678901234567890,"h":"a<b>&c"},"claudeAiOauth":{"accessToken":"zzold-access-0001","refreshToken":"zzold-refresh-0001","expiresAt":%.0f,"scopes":["user:inference"],"subscriptionType":"max"},"last":[1.10]}`, now-1000))
	jwt := "eyJh." + base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%.0f}`, now/1000+9000))) + ".zzcodexsig"
	put(".codex/auth.json", `{"tokens":{"access_token":"`+jwt+`","account_id":"zzacct-1"}}`)
	t.Setenv("KULIS_RELEASES_URL", "https://api.github.com/repos/demo/kulis/releases/latest")
	var bad []string
	var mu sync.Mutex
	fake := &fakeNet{}
	fake.answer = func(r *http.Request, body string) (int, http.Header, string) {
		auth := r.Header.Get("Authorization")
		complain := func(s string) { mu.Lock(); bad = append(bad, s); mu.Unlock() }
		switch r.URL.Host {
		case "platform.claude.com":
			if auth != "" || !strings.Contains(body, "zzold-refresh-0001") {
				complain("refresh request")
			}
			return 200, nil, `{"access_token":"zznew-access-0002","refresh_token":"zznew-refresh-0002","expires_in":3600}`
		case "api.anthropic.com":
			if auth != "Bearer zznew-access-0002" {
				complain("usage request with " + auth)
			}
			return 200, nil, fmt.Sprintf(`{"five_hour":{"utilization":37.5,"resets_at":%q},"seven_day":{"utilization":12,"resets_at":null}}`, time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano))
		case "chatgpt.com":
			if r.Header.Get("ChatGPT-Account-Id") != "zzacct-1" {
				complain("codex account")
			}
			return 429, http.Header{"Retry-After": {"7200"}}, `zz-error-body ` + auth
		case "api.github.com":
			return 200, nil, `{"tag_name":"v9.9.9","html_url":"https://github.com/demo/kulis/releases/tag/v9.9.9"}`
		}
		if auth != "" {
			complain("token to " + r.URL.Host)
		}
		return 503, nil, ""
	}
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NetDoer: fake, History: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					a.networkTick()
					a.sendHealth()
				}
			}
		}()
	}
	deadline := time.Now().Add(10 * time.Second)
	for fake.count("api.github.com") == 0 || fake.count("api.anthropic.com") == 0 || fake.count("chatgpt.com") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("not every feature polled")
		}
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	marks := []string{"zzold-", "zznew-", "zzcodexsig", "zzacct", "zz-error-body"}
	assertNoTrace(t, a, marks...)
	h := jsonStr(getJSON(t, a.Port(), "/api/health"))
	for _, want := range []string{`"latest":"9.9.9"`, `"newer":true`, `"tokenState":"refreshed"`, `"kind":"http"`} {
		if !strings.Contains(h, want) {
			t.Errorf("health misses %s: %s", want, h)
		}
	}
	lim := jsonStr(a.limitsView())
	if !strings.Contains(lim, "37.5") {
		t.Errorf("limits miss the live reading: %s", lim)
	}
	a.Close()
	close(stop)
	wg.Wait()
	for _, host := range []string{"platform.claude.com", "api.anthropic.com", "chatgpt.com", "api.github.com"} {
		if n := fake.count(host); n != 1 {
			t.Errorf("%s asked %d times", host, n)
		}
	}
	if len(bad) > 0 {
		t.Errorf("wrong requests: %v", bad)
	}
	b, _ := os.ReadFile(filepath.Join(home, ".claude", ".credentials.json"))
	for _, want := range []string{"zznew-access-0002", "zznew-refresh-0002", "12345678901234567890", `"a<b>&c"`, `"subscriptionType":"max"`, `"last":[1.10]`} {
		if !strings.Contains(string(b), want) {
			t.Errorf("credentials file misses %s: %s", want, b)
		}
	}
	if st, _ := os.Stat(filepath.Join(home, ".claude", ".credentials.json")); st.Mode().Perm() != 0o600 && os.PathSeparator == '/' {
		t.Errorf("mode %v", st.Mode())
	}
}
