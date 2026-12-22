package app

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Ports of test/e2e.test.js (AC18): the whole app over a synthetic home, observed only through HTTP and SSE.

func e2eLine(id string) string {
	return fmt.Sprintf(`{"type":"assistant","sessionId":"e2e-sess","cwd":"/work/demo-proj","timestamp":"%s","requestId":"req-%s","message":{"id":"msg-%s","role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"text","text":"hello"}],"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}`+"\n",
		time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), id, id)
}

type e2eSSE struct {
	frames chan map[string]any
	body   interface{ Close() error }
}

func e2eOpen(t *testing.T, port int) *e2eSSE {
	t.Helper()
	res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/events", port))
	if err != nil {
		t.Fatal(err)
	}
	s := &e2eSSE{frames: make(chan map[string]any, 256), body: res.Body}
	t.Cleanup(func() { res.Body.Close() })
	go func() {
		sc := bufio.NewScanner(res.Body)
		sc.Buffer(make([]byte, 1<<20), 64<<20)
		for sc.Scan() {
			if line, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
				var f map[string]any
				if json.Unmarshal([]byte(line), &f) == nil {
					select {
					case s.frames <- f:
					default:
					}
				}
			}
		}
		close(s.frames)
	}()
	return s
}

func (s *e2eSSE) next(t *testing.T, d time.Duration) map[string]any {
	t.Helper()
	select {
	case f, ok := <-s.frames:
		if !ok {
			t.Fatal("stream ended")
		}
		return f
	case <-time.After(d):
		t.Fatal("timeout waiting for a frame")
	}
	return nil
}

func TestE2EHelloThenPatchAfterAppend(t *testing.T) {
	home := filepath.Join(t.TempDir(), "kulis-e2e-home")
	dir := filepath.Join(home, ".claude", "projects", "-work-demo-proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "e2e-sess.jsonl")
	if err := os.WriteFile(file, []byte(e2eLine("a")), 0o644); err != nil {
		t.Fatal(err)
	}
	idle, fin := 500.0, 1500.0
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, IdleMs: &idle, FinishMs: &fin})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if a.Port() <= 0 {
		t.Fatal("no port")
	}
	c := e2eOpen(t, a.Port())
	hello := c.next(t, 10*time.Second)
	if hello["type"] != "hello" || hello["data"].(map[string]any)["apiVersion"] != 1.0 {
		t.Fatalf("first frame: %.200v", hello)
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(e2eLine("b")); err != nil {
		t.Fatal(err)
	}
	f.Close()
	var patch map[string]any
	deadline := time.After(20 * time.Second)
	for patch == nil {
		select {
		case fr, ok := <-c.frames:
			if !ok {
				t.Fatal("stream ended before a patch")
			}
			if fr["type"] == "patch" {
				patch = fr
			}
		case <-deadline:
			t.Fatal("no patch after appending to the transcript")
		}
	}
	if patch["v"] != 1.0 || patch["seq"].(float64) <= hello["seq"].(float64) {
		t.Fatalf("patch envelope: v=%v seq=%v hello seq=%v", patch["v"], patch["seq"], hello["seq"])
	}
	// The home path never leaves the API (the folder name is unique to this test).
	snap := getJSON(t, a.Port(), "/api/snapshot")
	for _, v := range []any{patch, snap, hello} {
		if b, _ := json.Marshal(v); strings.Contains(string(b), "kulis-e2e-home") {
			t.Fatalf("the home path leaked: %.300s", b)
		}
	}
	for _, p := range []string{"/api/stats", "/api/health", "/api/pricing"} {
		getJSON(t, a.Port(), p)
	}
	res, err := http.DefaultClient.Do(mustReq(t, a.Port(), "evil.example"))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatalf("foreign Host: %d", res.StatusCode)
	}
}

func mustReq(t *testing.T, port int, host string) *http.Request {
	t.Helper()
	req, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/api/health", port), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = host
	return req
}

func TestE2EAbsentAgentDirsDoNotBreakTheApp(t *testing.T) {
	home := t.TempDir() // no .claude, .omp, .codex ... at all
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	snap := getJSON(t, a.Port(), "/api/snapshot")
	if snap["ready"] != true {
		t.Fatalf("snapshot not ready: %v", snap["ready"])
	}
	if s, _ := snap["sessions"].([]any); len(s) != 0 {
		t.Fatalf("sessions on an empty home: %v", s)
	}
	for _, p := range []string{"/api/stats", "/api/health", "/api/limits", "/api/summary"} {
		getJSON(t, a.Port(), p)
	}
}

func TestE2EDemoModeLeavesTheHomeAlone(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "no-such-home")
	seed := 5
	a, err := Start(Options{Home: missing, Demo: true, Seed: &seed, RepoRoot: repoRoot(t), NoNetwork: true})
	if err != nil {
		t.Fatal(err)
	}
	c := e2eOpen(t, a.Port())
	if f := c.next(t, 10*time.Second); f["type"] != "hello" {
		t.Fatalf("first frame: %.200v", f)
	}
	snap := getJSON(t, a.Port(), "/api/snapshot")
	if b, _ := json.Marshal(snap); !strings.Contains(strings.ToLower(string(b)), "claude") {
		t.Fatalf("demo snapshot has no claude session: %.300s", b)
	}
	a.Close()
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatalf("demo mode created or touched the home dir (%v)", err)
	}
}
