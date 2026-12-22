package updatecheck

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	knet "kulis/internal/net"
)

const URL_ = "https://api.github.com/repos/example/Kulis/releases/latest"

func rel(o map[string]any) map[string]any {
	m := map[string]any{"tag_name": "v9.9.9", "html_url": "https://github.com/example/Kulis/releases/tag/v9.9.9"}
	for k, v := range o {
		m[k] = v
	}
	return m
}

// okFetch is the real net.FetchJSON with an injected Doer that answers payload.
func okFetch(payload any, calls *[]string) knet.Fetch {
	doer := knet.DoerFunc(func(r *http.Request) (*http.Response, error) {
		if calls != nil {
			*calls = append(*calls, r.URL.String())
		}
		b, _ := json.Marshal(payload)
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(string(b)))}, nil
	})
	return func(u string, o knet.Options) knet.Result { o.Doer = doer; return knet.FetchJSON(u, o) }
}

func cmp(a, b string) any {
	if r := CompareSemver(a, b); r != nil {
		return *r
	}
	return nil
}

func TestSemver(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want any
	}{{"0.10.0", "0.9.0", 1}, {"v1.0.0", "1.0.0", 0}, {"0.2.0", "0.4.0", -1}, {"1.0.0-rc.1", "1.0.0", -1}, {"1.0.0", "1.0.0-rc.1", 1},
		{"1.0.0-rc.1", "1.0.0-rc.2", -1}, {"1.0.0+b1", "1.0.0", 0}, {"1.0", "1.0.0", nil}, {"latest", "1.0.0", nil}, {"", "1.0.0", nil}} {
		if got := cmp(c.a, c.b); got != c.want {
			t.Fatal(c, got)
		}
	}
	if ParseSemver("") != nil || ParseSemver(" v1.2.3 ").Core != [3]int{1, 2, 3} {
		t.Fatal()
	}
}

func TestNewerRelease(t *testing.T) {
	mk := func(tag, current string) *Check {
		return New(Options{Fetch: okFetch(rel(map[string]any{"tag_name": tag}), nil), Current: current, URL: URL_})
	}
	a := mk("v0.4.0", "0.2.0")
	a.MaybeFetch()
	if !reflect.DeepEqual(a.Get(), map[string]any{"current": "0.2.0", "latest": "0.4.0", "url": "https://github.com/example/Kulis/releases/tag/v9.9.9", "newer": true}) {
		t.Fatal(a.Get())
	}
	for _, tag := range []string{"v0.2.0", "v0.1.0"} {
		b := mk(tag, "0.2.0")
		b.MaybeFetch()
		if b.Get()["newer"] != false {
			t.Fatal(tag)
		}
	}
}

func TestGarbageIgnored(t *testing.T) {
	empty := map[string]any{"current": "0.2.0", "latest": nil, "url": nil, "newer": false}
	for _, p := range []any{nil, []any{}, "x", map[string]any{}, rel(map[string]any{"tag_name": "banana"}), rel(map[string]any{"tag_name": 5}),
		rel(map[string]any{"html_url": "https://evil.example/x"}), rel(map[string]any{"html_url": "javascript:alert(1)"}),
		rel(map[string]any{"html_url": "https://user@github.com/x"}), rel(map[string]any{"draft": true}), rel(map[string]any{"prerelease": true})} {
		u := New(Options{Fetch: okFetch(p, nil), Current: "0.2.0", URL: URL_})
		u.MaybeFetch()
		if !reflect.DeepEqual(u.Get(), empty) {
			t.Fatal(p, u.Get())
		}
	}
	bad := New(Options{Fetch: func(u string, o knet.Options) knet.Result {
		o.Doer = knet.DoerFunc(func(*http.Request) (*http.Response, error) { return nil, errors.New("boom") })
		return knet.FetchJSON(u, o)
	}, Current: "0.2.0", URL: URL_})
	bad.MaybeFetch()
	if bad.Get()["newer"] != false {
		t.Fatal()
	}
	New(Options{Fetch: func(string, knet.Options) knet.Result { panic("x") }, Current: "0.2.0", URL: URL_}).MaybeFetch()
}

func TestThrottleAndBlocked(t *testing.T) {
	tm := 1_000_000.0
	var calls []string
	u := New(Options{Fetch: okFetch(rel(nil), &calls), Current: "0.2.0", URL: URL_, Now: func() float64 { return tm }})
	u.MaybeFetch()
	u.MaybeFetch()
	tm += 23 * 3600_000
	u.MaybeFetch()
	if len(calls) != 1 {
		t.Fatal(calls)
	}
	tm += 2 * 3600_000
	u.MaybeFetch()
	if len(calls) != 2 {
		t.Fatal()
	}
	// a stepped-back clock retries
	tm -= 30 * 24 * 3600_000
	u.MaybeFetch()
	if len(calls) != 3 {
		t.Fatal()
	}
	New(Options{Fetch: okFetch(rel(nil), &calls), Current: "0.2.0", URL: ""}).MaybeFetch()
	other := New(Options{Fetch: okFetch(rel(nil), &calls), Current: "0.2.0", URL: "https://evil.example/r"})
	other.MaybeFetch()
	if len(calls) != 3 || other.Get()["newer"] != false {
		t.Fatal(calls)
	}
}
