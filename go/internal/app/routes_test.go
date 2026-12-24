package app

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/server"
)

// Every endpoint has a `GET` row in docs/PROTOCOL.md, and every row an endpoint.
func TestRoutesAreDocumented(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(repoRoot(t), "docs", "PROTOCOL.md"))
	if err != nil {
		t.Fatal(err)
	}
	documented := map[string]bool{}
	for _, m := range regexp.MustCompile("(?m)^\\| `GET (/api/[a-z/-]+)").FindAllStringSubmatch(string(b), -1) {
		documented[m[1]] = true
	}
	served := map[string]bool{"/api/events": true} // the server's own
	for _, r := range startHidden(t, `{}`).routes() {
		served[r.path] = true
		if r.raw != strings.HasPrefix(r.path, "/api/vault") {
			t.Errorf("%s: raw = %v; only the vault may bypass the redactor", r.path, r.raw)
		}
	}
	for p := range served {
		if !documented[p] {
			t.Errorf("%s is served and not in docs/PROTOCOL.md", p)
		}
	}
	for p := range documented {
		if !served[p] {
			t.Errorf("%s is in docs/PROTOCOL.md and not served", p)
		}
	}
}

// Query parameters are checked and clamped in the views, whatever a client sends.
func TestRouteParameters(t *testing.T) {
	a := startHidden(t, `{}`)
	now := jsx.NowMs()
	var evs []event.Event
	for i := range 60 {
		evs = append(evs, event.Event{Key: fmt.Sprint("m", i), Harness: "claude", SessionID: "s", Ts: now - 1000 - float64(i), Type: "message", Role: "user", Text: fmt.Sprint("findme ", i)})
	}
	a.ingestLocked(evs)
	for q, want := range map[string]int{"": 400, "?q=a": 400, "?q=+a+": 400, "?q=" + strings.Repeat("x", 201): 400, "?q=ab": 200, "?q=" + strings.Repeat("x", 200): 200} {
		res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/search%s", a.Port(), q))
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != want {
			t.Errorf("search %.20q: %d, want %d", q, res.StatusCode, want)
		}
	}
	for limit, want := range map[string]int{"999": 50, "abc": 50, "": 50, "0": 1, "2.9": 2, "-4": 1} {
		if n := len(getJSON(t, a.Port(), "/api/search?q=findme&limit="+limit)["results"].([]any)); n != want {
			t.Errorf("limit %q: %d results, want %d", limit, n, want)
		}
	}
	for path, want := range map[string]string{"projects?range=x": "7d", "projects": "7d", "projects?range=all": "all", "projects?range=30d": "30d"} {
		if got := getJSON(t, a.Port(), "/api/"+path)["range"]; got != want {
			t.Errorf("%s: range %v, want %s", path, got, want)
		}
	}
	for path, want := range map[string]string{"models?window=all": "7d", "models?window=today": "today"} {
		if got := getJSON(t, a.Port(), "/api/"+path)["window"]; got != want {
			t.Errorf("%s: window %v, want %s", path, got, want)
		}
	}
	for q, want := range map[string]string{"from=1000&to=100000000&step=1": "[1.36e+07 1e+08 120000]", "from=9e7&to=9e7&step=1": "[9e+07 9e+07 5000]", "from=9e7&to=8.9e7&step=7000.5": "[8.9e+07 8.9e+07 7000]"} {
		r := getJSON(t, a.Port(), "/api/replay?"+q)
		if got := fmt.Sprint([]any{r["from"], r["to"], r["step"]}); got != want {
			t.Errorf("replay %s: %s, want %s", q, got, want)
		}
	}
}

// A removed session is announced under the id the clients know it by, also when the redactor changes that id.
func TestRemovedSessionKeepsItsSentID(t *testing.T) {
	a, err := Start(Options{Home: "/home/zzuser", RepoRoot: repoRoot(t), NoNetwork: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var sent, removed []string
	defer a.bus.Subscribe(func(_ string, payload any) {
		if p, ok := payload.(server.Patch); ok {
			for _, s := range p.Sessions {
				sent = append(sent, s["id"].(string))
			}
			removed = append(removed, p.Removed...)
		}
	})()
	a.ingestLocked([]event.Event{{Key: "k", Harness: "claude", SessionID: "x:/home/zzuser/s", Ts: jsx.NowMs(), Type: "session"}})
	a.mu.Lock()
	defer a.mu.Unlock()
	a.dropSession("x:/home/zzuser/s")
	if len(sent) != 1 || len(removed) != 1 || sent[0] != removed[0] || strings.Contains(sent[0], "zzuser") {
		t.Errorf("sent as %q, removed as %q", sent, removed)
	}
}
