package net

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

const urlOK = "https://api.anthropic.com/api/oauth/usage"

func resp(status int, body string, h map[string]string) *http.Response {
	hd := http.Header{}
	for k, v := range h {
		hd.Set(k, v)
	}
	return &http.Response{StatusCode: status, Header: hd, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}
}

func okDoer(body string) Doer {
	return DoerFunc(func(*http.Request) (*http.Response, error) { return resp(200, body, nil), nil })
}

func TestHosts(t *testing.T) {
	want := []string{"api.anthropic.com", "api.github.com", "chatgpt.com", "opencode.ai", "openrouter.ai", "platform.claude.com", "status.anthropic.com", "status.openai.com"}
	if !reflect.DeepEqual(Hosts, want) {
		t.Fatal(Hosts)
	}
}

func TestSuccess(t *testing.T) {
	r := FetchJSON(urlOK, Options{Doer: okDoer(`{"a":1}`)})
	b, _ := json.Marshal(r)
	if string(b) != `{"json":{"a":1},"ok":true,"status":200}` {
		t.Fatal(string(b))
	}
}

func TestHeadersAndMethod(t *testing.T) {
	var seen *http.Request
	d := DoerFunc(func(r *http.Request) (*http.Response, error) { seen = r; return resp(200, "{}", nil), nil })
	FetchJSON(urlOK, Options{Headers: map[string]string{"x-test": "v"}, Doer: d})
	if seen.Header.Get("x-test") != "v" || seen.Method != "GET" || seen.Header.Get("Accept") != "application/json" {
		t.Fatal(seen.Header, seen.Method)
	}
	FetchJSON(urlOK, Options{JSON: map[string]any{"a": 1}, Doer: d})
	b, _ := io.ReadAll(seen.Body)
	if seen.Method != "POST" || seen.Header.Get("Content-Type") != "application/json" || string(b) != `{"a":1}` {
		t.Fatal(seen.Method, string(b))
	}
}

func TestDefaultClientRefusesRedirects(t *testing.T) {
	c := DefaultClient()
	if c.CheckRedirect == nil || c.CheckRedirect(nil, nil) == nil {
		t.Fatal("redirects must be refused")
	}
	if c.Transport.(*http.Transport).Proxy != nil {
		t.Fatal("no proxy")
	}
}

func TestBlocked(t *testing.T) {
	calls := 0
	d := DoerFunc(func(*http.Request) (*http.Response, error) { calls++; return resp(200, "{}", nil), nil })
	for _, u := range []string{
		"http://api.anthropic.com/x", "https://evil.example.com/x", "https://api.anthropic.com.evil.com/x",
		"https://evilapi.anthropic.com/x", "https://sub.api.anthropic.com/x", "ftp://api.anthropic.com/x",
		"https://api.anthropic.com@evil.com/x", "not a url", "", "file:///etc/passwd", "https://chatgpt.com.evil.io/",
		"https://user:pw@api.anthropic.com/x", "https://api.anthropic.com:8443/x", "http://opencode.ai/inference/go/v1/usage",
		"https://evil.opencode.ai/x", "https://opencode.ai.evil.io/x",
	} {
		r := FetchJSON(u, Options{Doer: d})
		if r.OK || r.Kind != "blocked" {
			t.Fatal(u, r)
		}
		if !reflect.DeepEqual(r.Map(), map[string]any{"ok": false, "kind": "blocked"}) {
			t.Fatal(r.Map())
		}
	}
	if calls != 0 {
		t.Fatal(calls)
	}
}

func TestEveryHostAccepted(t *testing.T) {
	for _, h := range Hosts {
		if r := FetchJSON("https://"+h+"/x", Options{Doer: okDoer("{}")}); !r.OK {
			t.Fatal(h, r)
		}
	}
	if r := FetchJSON("https://API.anthropic.com:443/x", Options{Doer: okDoer("{}")}); !r.OK {
		t.Fatal(r)
	}
}

func TestTimeout(t *testing.T) {
	// honours the context
	d := DoerFunc(func(r *http.Request) (*http.Response, error) {
		<-r.Context().Done()
		return nil, errors.New("aborted secret-msg")
	})
	t0 := time.Now()
	r := FetchJSON(urlOK, Options{Doer: d, TimeoutMs: 30})
	if r.OK || r.Kind != "timeout" || time.Since(t0) > 2*time.Second {
		t.Fatal(r)
	}
	// ignores the context
	block := make(chan struct{})
	defer close(block)
	d2 := DoerFunc(func(r *http.Request) (*http.Response, error) { <-block; return resp(200, "{}", nil), nil })
	if r := FetchJSON(urlOK, Options{Doer: d2, TimeoutMs: 30}); r.Kind != "timeout" {
		t.Fatal(r)
	}
}

func TestTooLarge(t *testing.T) {
	big := `{"pad":"` + strings.Repeat("x", 500) + `"}`
	if r := FetchJSON(urlOK, Options{Doer: okDoer(big), MaxBytes: 100}); r.Kind != "toolarge" {
		t.Fatal(r)
	}
	if r := FetchJSON(urlOK, Options{Doer: okDoer(big), MaxBytes: int64(len(big) + 10)}); !r.OK {
		t.Fatal(r)
	}
	// streamed without content-length
	d := DoerFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, ContentLength: -1, Body: io.NopCloser(strings.NewReader(strings.Repeat("x", 5000)))}, nil
	})
	if r := FetchJSON(urlOK, Options{Doer: d, MaxBytes: 1000}); r.Kind != "toolarge" {
		t.Fatal(r)
	}
}

func TestHTTPStatusAndRetryAfter(t *testing.T) {
	for _, st := range []int{400, 401, 403, 404, 429, 500, 503} {
		r := FetchJSON(urlOK, Options{Doer: DoerFunc(func(*http.Request) (*http.Response, error) { return resp(st, `{"e":1}`, nil), nil })})
		if r.OK || r.Kind != "http" || r.Status != st || r.RetryAfterS != nil {
			t.Fatal(st, r)
		}
	}
	r := FetchJSON(urlOK, Options{Doer: DoerFunc(func(*http.Request) (*http.Response, error) {
		return resp(429, "{}", map[string]string{"retry-after": "120"}), nil
	})})
	if r.Kind != "http" || r.Status != 429 || r.RetryAfterS == nil || *r.RetryAfterS != 120 {
		t.Fatal(r)
	}
	for _, h := range []string{"soon", "-5", "99999999"} {
		r := FetchJSON(urlOK, Options{Doer: DoerFunc(func(*http.Request) (*http.Response, error) {
			return resp(503, "{}", map[string]string{"retry-after": h}), nil
		})})
		if r.RetryAfterS != nil && (*r.RetryAfterS < 0 || *r.RetryAfterS > 86400) {
			t.Fatal(h, *r.RetryAfterS)
		}
	}
	now := float64(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
	r = FetchJSON(urlOK, Options{Now: func() float64 { return now }, Doer: DoerFunc(func(*http.Request) (*http.Response, error) {
		return resp(503, "{}", map[string]string{"retry-after": "Thu, 01 Jan 2026 00:01:00 GMT"}), nil
	})})
	if r.RetryAfterS == nil || *r.RetryAfterS != 60 {
		t.Fatal(r)
	}
}

func TestBadJSON(t *testing.T) {
	for _, b := range []string{"not json", `{"a":`, ""} {
		if r := FetchJSON(urlOK, Options{Doer: okDoer(b)}); r.OK || r.Kind != "badjson" {
			t.Fatal(b, r)
		}
	}
}

func TestNetworkErrors(t *testing.T) {
	r := FetchJSON(urlOK, Options{Doer: DoerFunc(func(*http.Request) (*http.Response, error) { return nil, errors.New("fetch failed") })})
	if r.OK || r.Kind != "network" {
		t.Fatal(r)
	}
	r = FetchJSON(urlOK, Options{Doer: DoerFunc(func(*http.Request) (*http.Response, error) { panic("sync boom") })})
	if r.OK || r.Kind != "network" {
		t.Fatal(r)
	}
	r = FetchJSON(urlOK, Options{Doer: DoerFunc(func(*http.Request) (*http.Response, error) { return nil, nil })})
	if r.Kind != "network" {
		t.Fatal(r)
	}
}

func TestNoLeaks(t *testing.T) {
	U := "https://api.anthropic.com/path-MARKER-9f2"
	H := "HEADER-SENTINEL-77"
	M := "ERRMSG-SENTINEL-55"
	impls := []Doer{
		DoerFunc(func(*http.Request) (*http.Response, error) { return nil, errors.New(M + " " + U + " " + H) }),
		okDoer("nope"),
		DoerFunc(func(*http.Request) (*http.Response, error) {
			return resp(500, `{"x":"`+M+`"}`, map[string]string{"retry-after": "3", "x-echo": H}), nil
		}),
		DoerFunc(func(*http.Request) (*http.Response, error) {
			time.Sleep(60 * time.Millisecond)
			return nil, errors.New(M)
		}),
	}
	for _, d := range impls {
		r := FetchJSON(U, Options{Headers: map[string]string{"Authorization": H}, Doer: d, TimeoutMs: 20})
		b, _ := json.Marshal(r)
		for _, leak := range []string{U, "MARKER-9f2", H, M} {
			if strings.Contains(string(b), leak) {
				t.Fatal(leak, string(b))
			}
		}
	}
	b, _ := json.Marshal(FetchJSON("https://evil.example.com/MARKER-9f2", Options{Headers: map[string]string{"Authorization": H}, Doer: okDoer("{}")}))
	if strings.Contains(string(b), "MARKER") || strings.Contains(string(b), H) || strings.Contains(string(b), "evil") {
		t.Fatal(string(b))
	}
}

func TestClientOffSwitch(t *testing.T) {
	calls := 0
	d := DoerFunc(func(*http.Request) (*http.Response, error) { calls++; return resp(200, "{}", nil), nil })
	if r := New(Config{Doer: d, Env: map[string]string{"KULIS_NET": "0"}}).Fetch(urlOK, Options{}); r.Kind != "blocked" || calls != 0 {
		t.Fatal(r, calls)
	}
	c := New(Config{Doer: d, Env: map[string]string{"KULIS_NET": ""}})
	if c.Off() {
		t.Fatal("off")
	}
	if r := c.Fetch(urlOK, Options{}); !r.OK || calls != 1 {
		t.Fatal(r)
	}
	for _, v := range []string{"0", "false", " OFF ", "No"} {
		if !EnvOff(v) {
			t.Fatal(v)
		}
	}
	for _, v := range []string{"", "1", "yes", "nope"} {
		if EnvOff(v) {
			t.Fatal(v)
		}
	}
}
