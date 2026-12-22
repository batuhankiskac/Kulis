package net

import (
	"compress/gzip"
	"context"
	"crypto/tls"
	"io"
	stdnet "net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The default client against a real TLS server on loopback (every dial goes there): a redirect never carries the
// request to another place, and slow, hanging or oversized answers end within the bounds.
func TestDefaultClientAgainstRealServer(t *testing.T) {
	var followed atomic.Int32
	stop := make(chan struct{})
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect":
			http.Redirect(w, r, "https://openrouter.ai/landed", http.StatusTemporaryRedirect)
		case "/landed":
			followed.Add(1)
		case "/hang":
			<-stop
		case "/drip":
			for {
				select {
				case <-stop:
					return
				case <-r.Context().Done():
					return
				case <-time.After(20 * time.Millisecond):
					_, _ = w.Write([]byte(" "))
					w.(http.Flusher).Flush()
				}
			}
		case "/bomb":
			w.Header().Set("Content-Encoding", "gzip")
			z := gzip.NewWriter(w)
			_, _ = io.CopyN(z, zeros{}, 5<<20)
			_ = z.Close()
		case "/ok":
			b, _ := io.ReadAll(r.Body)
			_, _ = w.Write([]byte(`{"method":"` + r.Method + `","auth":"` + r.Header.Get("Authorization") + `","n":` + string(b) + `}`))
		}
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()
	defer close(stop)
	c := DefaultClient()
	tr := c.Transport.(*http.Transport)
	tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // the loopback test certificate names another host
	tr.DialContext = func(ctx context.Context, _, _ string) (stdnet.Conn, error) {
		return (&stdnet.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}
	defer tr.CloseIdleConnections()
	get := func(path string, o Options) Result {
		t.Helper()
		o.Doer, o.Headers, o.TimeoutMs = c, map[string]string{"Authorization": "Bearer zz-secret"}, 20_000
		if path == "/hang" || path == "/drip" {
			o.TimeoutMs = 500
		}
		t0 := time.Now()
		r := FetchJSON("https://api.github.com"+path, o)
		if d := time.Since(t0); d > 10*time.Second {
			t.Errorf("%s took %v", path, d)
		}
		if b, _ := r.MarshalJSON(); !r.OK && strings.Contains(string(b), "zz-secret") {
			t.Errorf("%s: result carries the token", path)
		}
		return r
	}
	for path, kind := range map[string]string{"/redirect": "network", "/hang": "timeout", "/drip": "timeout", "/bomb": "toolarge"} {
		if r := get(path, Options{}); r.OK || r.Kind != kind {
			t.Errorf("%s: %+v, want %s", path, r, kind)
		}
	}
	if r := get("/redirect", Options{JSON: 1}); r.OK || r.Kind != "network" {
		t.Errorf("POST redirect: %+v", r)
	}
	if followed.Load() != 0 {
		t.Error("a redirect was followed")
	}
	if r := get("/ok", Options{JSON: 7}); !r.OK || r.JSON.(map[string]any)["n"] != 7.0 || r.JSON.(map[string]any)["method"] != "POST" {
		t.Errorf("/ok: %+v", r)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = ' '
	}
	return len(p), nil
}
