package server

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// sseFrames reads data frames from a new event stream until fn returns true or the deadline passes.
func sseFrames(t *testing.T, port int, d time.Duration, fn func(f map[string]any) bool) {
	t.Helper()
	res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/events", port))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	tm := time.AfterFunc(d, func() { res.Body.Close() })
	defer tm.Stop()
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(nil, 16<<20)
	for sc.Scan() {
		line, ok := strings.CutPrefix(sc.Text(), "data: ")
		if !ok {
			continue
		}
		var f map[string]any
		if err := json.Unmarshal([]byte(line), &f); err != nil {
			t.Fatal(err)
		}
		if fn(f) {
			return
		}
	}
}

// A patch sent while the hello snapshot is being built must reach the new client, after the hello.
func TestPatchDuringHelloIsNotLost(t *testing.T) {
	bus := NewBus()
	api := &API{
		Snapshot: func() any {
			v := map[string]any{"sessions": []any{map[string]any{"id": "gone"}}}
			bus.Emit("patch", Patch{Removed: []string{"gone"}}) // the state changes right after the snapshot was taken
			time.Sleep(100 * time.Millisecond)
			return v
		},
		Stats: func() any { return nil }, Health: func() any { return nil }, Routes: map[string]func(url.Values) (any, error){},
	}
	s, err := Start(Options{API: api, Bus: bus, PatchCoalesceMs: 10})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var types []string
	sseFrames(t, s.Port, 2*time.Second, func(f map[string]any) bool {
		types = append(types, f["type"].(string))
		return len(types) == 2
	})
	if strings.Join(types, ",") != "hello,patch" {
		t.Fatalf("frames = %v, want hello,patch", types)
	}
}

// Frames of concurrent emitters arrive in seq order.
func TestConcurrentEmitsKeepSeqOrder(t *testing.T) {
	s, bus := start(t)
	const each = 400
	go func() {
		time.Sleep(100 * time.Millisecond)
		var wg sync.WaitGroup
		for g := 0; g < 8; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < each; i++ {
					bus.Emit("notify", map[string]any{"i": i, "pad": strings.Repeat("x", (i%7)*100)})
				}
			}()
		}
		wg.Wait()
	}()
	want := 0.0
	sseFrames(t, s.Port, 10*time.Second, func(f map[string]any) bool {
		want++
		if f["seq"] != want {
			t.Fatalf("seq %v, want %v", f["seq"], want)
		}
		return want == 8*each+2
	})
	if want != 8*each+2 {
		t.Fatalf("got %v frames", want)
	}
}

// The Host header decides, also when the request line carries an absolute URL (net/http prefers the URL's host).
func TestHostGuardAbsoluteForm(t *testing.T) {
	s, _ := start(t)
	good := fmt.Sprintf("127.0.0.1:%d", s.Port)
	if st, _ := raw(t, s.Port, "GET http://"+good+"/api/health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n"); st != 403 {
		t.Fatalf("absolute form with a foreign Host: %d", st)
	}
	if st, _ := get(t, s.Port, "/api/health", "", "Origin: http://"+good+"\r\nOrigin: http://evil.example\r\n"); st != 403 {
		t.Fatalf("second Origin: %d", st)
	}
}

// A client that connects and never reads is dropped and leaves no goroutine behind.
func TestSilentClientIsDropped(t *testing.T) {
	s, bus := start(t)
	c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", s.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	fmt.Fprintf(c, "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:%d\r\n\r\n", s.Port)
	n := func() int { s.mu.Lock(); defer s.mu.Unlock(); return len(s.clients) }
	for i := 0; i < 100 && n() == 0; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	big := strings.Repeat("x", 256<<10)
	for i := 0; i < 200 && n() > 0; i++ {
		bus.Emit("notify", map[string]any{"b": big})
		time.Sleep(time.Millisecond)
	}
	if n() != 0 {
		t.Fatal("silent client was never dropped")
	}
}
