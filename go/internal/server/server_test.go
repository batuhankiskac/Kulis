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

func start(t *testing.T) (*Server, *Bus) {
	t.Helper()
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "index.html"), []byte("<h1>k</h1>"), 0o644)
	os.WriteFile(filepath.Join(root, ".secret"), []byte("x"), 0o644)
	bus := NewBus()
	api := &API{
		Snapshot: func() any { return map[string]any{"sessions": []any{}} },
		Stats:    func() any { return map[string]any{"ok": true} },
		Health:   func() any { return map[string]any{"ready": true} },
		Limits:   func() any { return map[string]any{"providers": []any{}} },
		Routes: map[string]func(url.Values) (any, error){
			"/api/session": func(q url.Values) (any, error) {
				if q.Get("id") == "x" {
					return map[string]any{"id": "x"}, nil
				}
				return nil, nil
			},
			"/api/search": func(q url.Values) (any, error) { return map[string]any{"q": q.Get("q"), "limit": q.Get("limit")}, nil },
		},
	}
	s, err := Start(Options{Port: 0, WebRoot: root, API: api, Bus: bus, PatchCoalesceMs: 20})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, bus
}

func raw(t *testing.T, port int, req string) (int, string) {
	t.Helper()
	c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte(req))
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func get(t *testing.T, port int, path, host string, hdr string) (int, string) {
	if host == "" {
		host = fmt.Sprintf("127.0.0.1:%d", port)
	}
	return raw(t, port, fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\n%sConnection: close\r\n\r\n", path, host, hdr))
}

func TestGuards(t *testing.T) {
	s, _ := start(t)
	p := s.Port
	if st, _ := get(t, p, "/api/health", "evil.example:80", ""); st != 403 {
		t.Fatalf("host: %d", st)
	}
	if st, _ := get(t, p, "/api/health", fmt.Sprintf("localhost:%d", p), ""); st != 200 {
		t.Fatalf("localhost: %d", st)
	}
	if st, _ := get(t, p, "/api/health", "", "Origin: http://evil.example\r\n"); st != 403 {
		t.Fatalf("origin: %d", st)
	}
	if st, _ := get(t, p, "/api/health", "", fmt.Sprintf("Origin: http://127.0.0.1:%d\r\n", p)); st != 200 {
		t.Fatalf("same origin: %d", st)
	}
	if st, _ := raw(t, p, fmt.Sprintf("POST /api/health HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", p)); st != 405 {
		t.Fatalf("post: %d", st)
	}
	if st, _ := get(t, p, "/../etc/passwd", "", ""); st != 403 {
		t.Fatalf("traversal: %d", st)
	}
	if st, _ := get(t, p, "/%2e%2e/x", "", ""); st != 403 {
		t.Fatalf("encoded traversal: %d", st)
	}
	if st, _ := get(t, p, "/.secret", "", ""); st != 404 {
		t.Fatalf("dotfile: %d", st)
	}
	if st, body := get(t, p, "/", "", ""); st != 200 || !strings.Contains(body, "<h1>") {
		t.Fatalf("index: %d %q", st, body)
	}
	if st, _ := get(t, p, "/api/nope", "", ""); st != 404 {
		t.Fatalf("unknown api: %d", st)
	}
	if st, _ := get(t, p, "/api/session?id=y", "", ""); st != 404 {
		t.Fatalf("nil route: %d", st)
	}
	if st, _ := get(t, p, "/api/search?q=a", "", ""); st != 400 {
		t.Fatalf("short query: %d", st)
	}
	st, body := get(t, p, "/api/search?q=ab&limit=999", "", "")
	if st != 200 || !strings.Contains(body, `"limit":"50"`) {
		t.Fatalf("search: %d %s", st, body)
	}
}

func TestSSEHelloLimitsAndCoalescedPatch(t *testing.T) {
	s, bus := start(t)
	c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", s.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	fmt.Fprintf(c, "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:%d\r\n\r\n", s.Port)
	br := bufio.NewReader(c)
	res, err := http.ReadResponse(br, nil)
	if err != nil || res.StatusCode != 200 {
		t.Fatal(err, res)
	}
	frames := make(chan map[string]any, 10)
	go func() {
		rd := bufio.NewReader(res.Body)
		for {
			line, err := rd.ReadString('\n')
			if err != nil {
				return
			}
			if strings.HasPrefix(line, "data: ") {
				var m map[string]any
				json.Unmarshal([]byte(line[6:]), &m)
				frames <- m
			}
		}
	}()
	next := func() map[string]any {
		select {
		case f := <-frames:
			return f
		case <-time.After(3 * time.Second):
			t.Fatal("timeout")
		}
		return nil
	}
	if f := next(); f["type"] != "hello" || f["seq"].(float64) != 1 {
		t.Fatalf("hello: %v", f)
	}
	if f := next(); f["type"] != "limits" {
		t.Fatalf("limits: %v", f)
	}
	time.Sleep(50 * time.Millisecond)
	bus.Emit("patch", Patch{Sessions: []map[string]any{{"id": "a", "n": 1.0}}})
	bus.Emit("patch", Patch{Sessions: []map[string]any{{"id": "a", "n": 2.0}, {"id": "b"}}, Removed: []string{"c"}})
	f := next()
	if f["type"] != "patch" {
		t.Fatalf("patch: %v", f)
	}
	ss := f["data"].(map[string]any)["sessions"].([]any)
	if len(ss) != 3 || ss[0].(map[string]any)["n"].(float64) != 2 || ss[2].(map[string]any)["removed"] != true {
		t.Fatalf("coalesce: %v", ss)
	}
	bus.Emit("stats", nil)
	if f := next(); f["type"] != "stats" || f["data"].(map[string]any)["ok"] != true {
		t.Fatalf("stats: %v", f)
	}
}

// R96-01: a malformed percent escape or a `;` must not drop the parameter (URLSearchParams keeps both).
func TestParseQueryLikeURLSearchParams(t *testing.T) {
	for raw, want := range map[string]string{
		"q=100%": "100%", "q=%zz": "%zz", "q=a;limit=2": "a;limit=2", "q=a+b%20c": "a b c", "q=x&q=y": "x", "q=%C5%9F": "\u015f", "q=%ff": "\ufffd", "q=a%2": "a%2", "%71=k": "k", "q=%+1": "% 1",
	} {
		if got := parseQuery(raw).Get("q"); got != want {
			t.Errorf("%q: got %q want %q", raw, got, want)
		}
	}
}
