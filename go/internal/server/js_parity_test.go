package server

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Cases that the removed Node server pinned (test/server.test.js) and the Go tests did not yet cover.

var jpSnapshot = map[string]any{"sessions": []any{map[string]any{"id": "s1", "harness": "claude"}}, "at": 1.0}

func jpAPI() *API {
	is := func(v any) Handler { return func(url.Values) (any, error) { return v, nil } }
	return &API{
		Snapshot: func() any { return jpSnapshot },
		Routes: map[string]Handler{
			"/api/snapshot": is(jpSnapshot),
			"/api/stats":    is(map[string]any{"today": map[string]any{"tokens": 5.0}}),
			"/api/health":   is(map[string]any{"adapters": []any{}}),
			"/api/pricing":  is(map[string]any{"updated": "2026-01-01", "models": []any{}}),
		},
	}
}

func jpStart(t *testing.T, api *API, o Options) (*Server, *Bus) {
	t.Helper()
	root := t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(root, "index.html"), []byte("<!doctype html><title>t</title><h1>hi</h1>"), 0o644))
	must(os.WriteFile(filepath.Join(root, "app.js"), []byte("export const x = 1;\n"), 0o644))
	must(os.WriteFile(filepath.Join(root, "styles.css"), []byte("body{margin:0}\n"), 0o644))
	must(os.MkdirAll(filepath.Join(root, "lib"), 0o755))
	must(os.WriteFile(filepath.Join(root, "lib", "format.js"), []byte("export {};\n"), 0o644))
	bus := NewBus()
	o.WebRoot, o.API, o.Bus = root, api, bus
	if o.PatchCoalesceMs == 0 {
		o.PatchCoalesceMs = 20
	}
	s, err := Start(o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, bus
}

type jpResp struct {
	status int
	h      http.Header
	body   string
}

// jpReq sends one raw request (any method, any Host) and reads the whole response.
func jpReq(t *testing.T, port int, method, path, host string, hdr ...string) jpResp {
	t.Helper()
	if host == "" {
		host = fmt.Sprintf("127.0.0.1:%d", port)
	}
	c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	req := fmt.Sprintf("%s %s HTTP/1.1\r\nHost: %s\r\n%sContent-Length: 0\r\nConnection: close\r\n\r\n", method, path, host, strings.Join(hdr, ""))
	if _, err := c.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(bufio.NewReader(c), &http.Request{Method: method})
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return jpResp{res.StatusCode, res.Header, string(b)}
}

func TestStaticFilesCarryCSPAndNosniff(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{})
	r := jpReq(t, s.Port, "GET", "/", "")
	if r.status != 200 || !strings.Contains(r.body, "<h1>hi</h1>") {
		t.Fatalf("index: %d %q", r.status, r.body)
	}
	if r.h.Get("Content-Security-Policy") == "" {
		t.Error("no CSP header on the index")
	}
	if r.h.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("nosniff = %q", r.h.Get("X-Content-Type-Options"))
	}
	js := jpReq(t, s.Port, "GET", "/app.js", "")
	if js.status != 200 || !strings.Contains(js.h.Get("Content-Type"), "javascript") {
		t.Fatalf("app.js: %d %q", js.status, js.h.Get("Content-Type"))
	}
	if css := jpReq(t, s.Port, "GET", "/styles.css", ""); css.status != 200 || !strings.Contains(css.h.Get("Content-Type"), "text/css") {
		t.Fatalf("styles.css: %d %q", css.status, css.h.Get("Content-Type"))
	}
	if st := jpReq(t, s.Port, "GET", "/lib/format.js", "").status; st != 200 {
		t.Fatalf("nested file: %d", st)
	}
	if st := jpReq(t, s.Port, "GET", "/nope.js", "").status; st != 404 {
		t.Fatalf("missing file: %d", st)
	}
	// The security headers also ride on errors and on API answers.
	for _, p := range []string{"/nope.js", "/api/snapshot", "/api/nope"} {
		if h := jpReq(t, s.Port, "GET", p, "").h; h.Get("Content-Security-Policy") == "" || h.Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("%s lacks security headers: %v", p, h)
		}
	}
}

func TestHeadIsServedAndOtherMethodsAre405(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{})
	h := jpReq(t, s.Port, "HEAD", "/", "")
	if h.status != 200 || h.body != "" {
		t.Fatalf("HEAD /: %d %q", h.status, h.body)
	}
	if h := jpReq(t, s.Port, "HEAD", "/api/snapshot", ""); h.status != 200 || h.body != "" || h.h.Get("Content-Type") == "" {
		t.Fatalf("HEAD api: %d %q %v", h.status, h.body, h.h)
	}
	for _, m := range []string{"POST", "PUT", "DELETE", "PATCH"} {
		for _, p := range []string{"/", "/api/snapshot"} {
			r := jpReq(t, s.Port, m, p, "")
			if r.status != 405 {
				t.Errorf("%s %s: %d", m, p, r.status)
			}
			if r.h.Get("Allow") != "GET, HEAD" {
				t.Errorf("%s %s: Allow = %q", m, p, r.h.Get("Allow"))
			}
		}
	}
}

func TestForeignHostAndOriginAreRefused(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{})
	p := s.Port
	for _, c := range []struct{ path, host string }{
		{"/", "evil.example"},
		{"/api/snapshot", fmt.Sprintf("evil.example:%d", p)},
		{"/", fmt.Sprintf("127.0.0.1:%d", p+1)},
		{"/api/events", "evil.example"},
	} {
		if st := jpReq(t, p, "GET", c.path, c.host).status; st != 403 {
			t.Errorf("GET %s Host %s: %d", c.path, c.host, st)
		}
	}
	for _, o := range []string{"http://evil.example", "null"} {
		if st := jpReq(t, p, "GET", "/api/snapshot", "", "Origin: "+o+"\r\n").status; st != 403 {
			t.Errorf("Origin %s: %d", o, st)
		}
	}
	if st := jpReq(t, p, "GET", "/api/snapshot", fmt.Sprintf("localhost:%d", p)).status; st != 200 {
		t.Errorf("localhost host: %d", st)
	}
	if st := jpReq(t, p, "GET", "/api/snapshot", "", fmt.Sprintf("Origin: http://127.0.0.1:%d\r\n", p)).status; st != 200 {
		t.Errorf("same origin: %d", st)
	}
}

func TestPathTraversalNeverLeaksFiles(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{})
	// A secret next to the web root must stay unreachable however the path is spelled.
	secret := filepath.Join(filepath.Dir(s.root), "outside-secret.txt")
	if err := os.WriteFile(secret, []byte("TOP-SECRET-MARKER"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{
		"/..%2f..%2f..%2fetc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/..%5c..%5cpasswd", "/lib/..%2f..%2f..%2fetc/hosts",
		"/%2e%2e%2foutside-secret.txt", "/../outside-secret.txt", "/lib/../../outside-secret.txt", "/%2e%2e/outside-secret.txt",
		"/..%2foutside-secret.txt", "/lib/%2e%2e/%2e%2e/outside-secret.txt", "/%00/../outside-secret.txt", "/lib%5c..%5c..%5coutside-secret.txt",
	} {
		r := jpReq(t, s.Port, "GET", p, "")
		if r.status != 403 && r.status != 404 {
			t.Errorf("%s -> %d", p, r.status)
		}
		if strings.Contains(r.body, "TOP-SECRET-MARKER") || strings.Contains(r.body, "root:") {
			t.Errorf("%s leaked a file: %q", p, r.body)
		}
	}
	if st := jpReq(t, s.Port, "GET", "/..%2f..%2f..%2fetc/passwd", "").status; st != 403 {
		t.Errorf("encoded slash traversal: %d, want 403", st)
	}
}

func TestAPIAnswersAreJSONWithNoStore(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{})
	for p, key := range map[string]string{"/api/snapshot": "sessions", "/api/stats": "today", "/api/health": "adapters", "/api/pricing": "updated"} {
		r := jpReq(t, s.Port, "GET", p, "")
		if r.status != 200 {
			t.Errorf("%s: %d", p, r.status)
			continue
		}
		if !strings.Contains(r.h.Get("Content-Type"), "application/json") || !strings.Contains(r.h.Get("Cache-Control"), "no-store") {
			t.Errorf("%s headers: %v", p, r.h)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(r.body), &m); err != nil {
			t.Errorf("%s: %v", p, err)
		} else if _, ok := m[key]; !ok {
			t.Errorf("%s has no %q: %s", p, key, r.body)
		}
	}
	// Error answers must not be cached either.
	for _, p := range []string{"/api/nope", "/api/search?q=a"} {
		if cc := jpReq(t, s.Port, "GET", p, "").h.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
			t.Errorf("%s Cache-Control = %q", p, cc)
		}
	}
}

func TestBaseServerHasNoOptionalRoutes(t *testing.T) {
	api := &API{Snapshot: jpAPI().Snapshot, Routes: map[string]Handler{"/api/snapshot": jpAPI().Routes["/api/snapshot"]}}
	s, _ := jpStart(t, api, Options{})
	for _, p := range []string{"/api/projects?range=all", "/api/search?q=hello", "/api/replay?from=1&to=2&step=5000", "/api/provider-status", "/api/limits", "/api/pricing"} {
		if st := jpReq(t, s.Port, "GET", p, "").status; st != 404 {
			t.Errorf("%s: %d, want 404", p, st)
		}
	}
	if st := jpReq(t, s.Port, "GET", "/api/snapshot", "").status; st != 200 {
		t.Fatalf("snapshot: %d", st)
	}
}

// jpStream is an open event stream: data frames and comment lines, read by a goroutine.
type jpStream struct {
	res      *http.Response
	frames   chan map[string]any
	comments chan string
}

func jpOpen(t *testing.T, port int) *jpStream {
	t.Helper()
	req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/api/events", port), nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	st := &jpStream{res: res, frames: make(chan map[string]any, 1000), comments: make(chan string, 100)}
	t.Cleanup(func() { res.Body.Close() })
	go func() {
		rd := bufio.NewReader(res.Body)
		for {
			line, err := rd.ReadString('\n')
			if err != nil {
				close(st.frames)
				return
			}
			line = strings.TrimRight(line, "\r\n")
			switch {
			case strings.HasPrefix(line, "data: "):
				var m map[string]any
				if json.Unmarshal([]byte(line[6:]), &m) == nil {
					st.frames <- m
				}
			case strings.HasPrefix(line, ":"):
				select {
				case st.comments <- line:
				default:
				}
			}
		}
	}()
	return st
}

// until reads frames until pred says stop, returning every frame seen.
func (st *jpStream) until(t *testing.T, pred func(all []map[string]any) bool) []map[string]any {
	t.Helper()
	var all []map[string]any
	deadline := time.After(5 * time.Second)
	for !pred(all) {
		select {
		case f, ok := <-st.frames:
			if !ok {
				t.Fatalf("stream ended; frames=%v", jpTypes(all))
			}
			all = append(all, f)
		case <-deadline:
			t.Fatalf("timeout; frames=%v", jpTypes(all))
		}
	}
	return all
}

func jpTypes(fs []map[string]any) []any {
	out := make([]any, len(fs))
	for i, f := range fs {
		out[i] = f["type"]
	}
	return out
}

func jpHas(fs []map[string]any, typ string) bool {
	for _, f := range fs {
		if f["type"] == typ {
			return true
		}
	}
	return false
}

func TestSSEHelloThenEnvelopesWithMonotonicSeq(t *testing.T) {
	s, bus := jpStart(t, jpAPI(), Options{})
	st := jpOpen(t, s.Port)
	if ct := st.res.Header.Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("content type %q", ct)
	}
	if cc := st.res.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") && !strings.Contains(cc, "no-cache") {
		t.Fatalf("cache-control %q", cc)
	}
	all := st.until(t, func(a []map[string]any) bool { return len(a) >= 1 })
	hello := all[0]
	data, _ := hello["data"].(map[string]any)
	if hello["type"] != "hello" || hello["v"] != 1.0 || data["apiVersion"] != 1.0 {
		t.Fatalf("hello: %v", hello)
	}
	snapJSON, _ := json.Marshal(data["snapshot"])
	want, _ := json.Marshal(jpSnapshot)
	if string(snapJSON) != string(want) {
		t.Fatalf("hello snapshot = %s, want %s", snapJSON, want)
	}
	bus.Emit("patch", Patch{Sessions: []map[string]any{{"id": "zz-patched"}}})
	bus.Emit("stats", map[string]any{"today": map[string]any{"tokens": 9.0}})
	bus.Emit("notify", map[string]any{"id": "n1", "title": "Done", "body": "agent finished", "level": "info"})
	bus.Emit("health", map[string]any{"adapters": []any{}})
	all = append(all, st.until(t, func(a []map[string]any) bool {
		return jpHas(a, "patch") && jpHas(a, "stats") && jpHas(a, "notify") && jpHas(a, "health")
	})...)
	for _, f := range all {
		switch f["type"] {
		case "patch":
			if b, _ := json.Marshal(f["data"]); !strings.Contains(string(b), "zz-patched") {
				t.Errorf("patch data: %s", b)
			}
		case "notify":
			d, _ := f["data"].(map[string]any)
			if d["title"] != "Done" || d["id"] != "n1" {
				t.Errorf("notify data: %v", d)
			}
		}
		if f["v"] != 1.0 {
			t.Errorf("frame without v=1: %v", f)
		}
	}
	for i := 1; i < len(all); i++ {
		if all[i]["seq"].(float64) <= all[i-1]["seq"].(float64) {
			t.Errorf("seq not increasing at %d: %v then %v", i, all[i-1]["seq"], all[i]["seq"])
		}
	}
}

func TestSSECoalescesABurstAndKeepsEverySession(t *testing.T) {
	s, bus := jpStart(t, jpAPI(), Options{PatchCoalesceMs: 60})
	st := jpOpen(t, s.Port)
	st.until(t, func(a []map[string]any) bool { return jpHas(a, "hello") })
	for i := 0; i < 20; i++ {
		bus.Emit("patch", Patch{Sessions: []map[string]any{{"id": fmt.Sprintf("burst-%d", i)}}})
	}
	all := st.until(t, func(a []map[string]any) bool {
		b, _ := json.Marshal(a)
		return strings.Contains(string(b), "burst-19")
	})
	patches := 0
	for _, f := range all {
		if f["type"] == "patch" {
			patches++
		}
	}
	if patches >= 20 {
		t.Errorf("not coalesced: %d patch frames", patches)
	}
	b, _ := json.Marshal(all)
	for i := 0; i < 20; i++ {
		if !strings.Contains(string(b), fmt.Sprintf("burst-%d", i)) {
			t.Errorf("burst-%d lost", i)
		}
	}
}

func TestSSEHeartbeatWhileIdle(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{HeartbeatMs: 40})
	st := jpOpen(t, s.Port)
	select {
	case c := <-st.comments:
		if !strings.HasPrefix(c, ":") {
			t.Fatalf("comment %q", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no heartbeat while idle")
	}
}

func TestCloseEndsOpenStreams(t *testing.T) {
	s, _ := jpStart(t, jpAPI(), Options{})
	st := jpOpen(t, s.Port)
	st.until(t, func(a []map[string]any) bool { return jpHas(a, "hello") })
	s.Close()
	select {
	case _, ok := <-st.frames:
		for ok { // drain what was queued; the channel must close
			_, ok = <-st.frames
		}
	case <-time.After(4 * time.Second):
		t.Fatal("stream still open after Close")
	}
	// Close is idempotent.
	s.Close()
}
